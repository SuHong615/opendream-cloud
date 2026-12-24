package controller

import (
	"context"
	"fmt"
	"reflect"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apiequality "k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/tools/record"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/log"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

const (
	OpenCodeDeploymentRetainUntilAnnotation = "opendream.cloud/retain-until"
	OpenCodeDeploymentRetainAnnotation      = "opendream.cloud/retain"
	OpenCodeDeploymentNetpolShared          = "shared-default"
	OpenCodeDeploymentNetpolDedicated       = "dedicated-default"
)

// OpenCodeDeploymentReconciler owns application runtime resources in a tenant
// namespace. It never adopts resources that belong to another tenant.
type OpenCodeDeploymentReconciler struct {
	client.Client
	Scheme   *runtime.Scheme
	Recorder record.EventRecorder
}

func (r *OpenCodeDeploymentReconciler) SetupWithManager(mgr ctrl.Manager) error {
	if r.Recorder == nil {
		r.Recorder = mgr.GetEventRecorderFor("opencode-deployment-operator")
	}
	return ctrl.NewControllerManagedBy(mgr).
		For(&workspacev1alpha1.OpenCodeDeployment{}).
		Owns(&appsv1.Deployment{}).
		Owns(&corev1.Pod{}).
		Owns(&corev1.Service{}).
		Owns(&networkingv1.NetworkPolicy{}).
		Complete(r)
}

func (r *OpenCodeDeploymentReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var deployment workspacev1alpha1.OpenCodeDeployment
	if err := r.Get(ctx, req.NamespacedName, &deployment); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	if !deployment.DeletionTimestamp.IsZero() {
		return r.reconcileFinalizer(ctx, &deployment)
	}
	if err := validateOpenCodeDeployment(&deployment); err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, &deployment, "failed", "InvalidSpec", err.Error())
	}
	if err := r.ensureTenant(ctx, &deployment); err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, &deployment, "failed", "TenantNamespaceConflict", err.Error())
	}
	if err := r.validateEnvSecret(ctx, &deployment); err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, &deployment, "failed", "RuntimeSecretInvalid", err.Error())
	}

	if !controllerutil.ContainsFinalizer(&deployment, workspacev1alpha1.OpenCodeDeploymentFinalizer) {
		controllerutil.AddFinalizer(&deployment, workspacev1alpha1.OpenCodeDeploymentFinalizer)
		if err := r.Update(ctx, &deployment); err != nil {
			return ctrl.Result{}, err
		}
		return ctrl.Result{Requeue: true}, nil
	}

	switch strings.ToLower(strings.TrimSpace(deployment.Spec.DesiredState)) {
	case "", "running":
		return r.reconcileDeploymentRunning(ctx, &deployment)
	case "stopped":
		return r.reconcileDeploymentStopped(ctx, &deployment)
	case "deleting":
		return r.reconcileDeploymentDeleting(ctx, &deployment)
	default:
		return ctrl.Result{}, r.setDeploymentStatus(ctx, &deployment, "failed", "UnsupportedDesiredState", "desiredState must be running, stopped or deleting")
	}
}

func validateOpenCodeDeployment(deployment *workspacev1alpha1.OpenCodeDeployment) error {
	spec := deployment.Spec
	for field, value := range map[string]string{
		"spec.orgId":         spec.OrgID,
		"spec.teamId":        spec.TeamID,
		"spec.deploymentId":  spec.DeploymentID,
		"spec.releaseId":     spec.ReleaseID,
		"spec.runtime.image": spec.Runtime.Image,
	} {
		if strings.TrimSpace(value) == "" {
			return fmt.Errorf("%s is required", field)
		}
	}
	if spec.Mode != "shared" && spec.Mode != "dedicated" {
		return fmt.Errorf("spec.mode must be shared or dedicated")
	}
	if spec.Runtime.Port < 1 || spec.Runtime.Port > 65535 {
		return fmt.Errorf("spec.runtime.port must be between 1 and 65535")
	}
	for _, item := range []struct {
		name  string
		value string
	}{
		{name: "spec.runtime.cpu", value: spec.Runtime.CPU},
		{name: "spec.runtime.memory", value: spec.Runtime.Memory},
	} {
		q, err := resource.ParseQuantity(item.value)
		if err != nil || q.Sign() <= 0 {
			return fmt.Errorf("%s must be a positive Kubernetes resource quantity", item.name)
		}
	}
	if spec.Mode == "dedicated" {
		size := strings.TrimSpace(spec.Runtime.StorageSize)
		if size == "" {
			size = "10Gi"
		}
		q, err := resource.ParseQuantity(size)
		if err != nil || q.Sign() <= 0 {
			return fmt.Errorf("spec.runtime.storageSize must be a positive Kubernetes resource quantity")
		}
	}
	if spec.Runtime.EnvFromSecret != "" {
		if errs := validation.IsDNS1123Subdomain(spec.Runtime.EnvFromSecret); len(errs) > 0 {
			return fmt.Errorf("spec.runtime.envFromSecret is invalid: %s", strings.Join(errs, "; "))
		}
	}
	switch spec.NetpolProfile {
	case OpenCodeDeploymentNetpolShared, OpenCodeDeploymentNetpolDedicated:
	default:
		return fmt.Errorf("spec.netpolProfile must be %s or %s", OpenCodeDeploymentNetpolShared, OpenCodeDeploymentNetpolDedicated)
	}
	if spec.RetentionPolicy.PVCRetainDays < 0 {
		return fmt.Errorf("spec.retentionPolicy.pvcRetainDays must be non-negative")
	}
	expectedNamespace := TenantNamespaceName(spec.OrgID)
	if deployment.Namespace != expectedNamespace {
		return fmt.Errorf("deployment must run in tenant namespace %s for org %s", expectedNamespace, spec.OrgID)
	}
	return nil
}

func syntheticWorkspaceForDeployment(deployment *workspacev1alpha1.OpenCodeDeployment) *workspacev1alpha1.OpencodeWorkspace {
	return &workspacev1alpha1.OpencodeWorkspace{
		ObjectMeta: metav1.ObjectMeta{Name: deployment.Name, Namespace: deployment.Namespace},
		Spec: workspacev1alpha1.OpencodeWorkspaceSpec{
			Owner:       workspacev1alpha1.Owner{OrgID: deployment.Spec.OrgID},
			Size:        workspacev1alpha1.Size4C8G,
			Image:       workspacev1alpha1.Image{Repository: deployment.Spec.Runtime.Image},
			Persistence: workspacev1alpha1.Persistence{Mode: "pvc"},
		},
	}
}

func (r *OpenCodeDeploymentReconciler) ensureTenant(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) error {
	tenant := syntheticWorkspaceForDeployment(deployment)
	tenantReconciler := &Reconciler{
		Client:   r.Client,
		Scheme:   r.Scheme,
		Recorder: r.Recorder,
	}
	if err := tenantReconciler.ensureTenantNamespace(ctx, tenant); err != nil {
		return err
	}
	return tenantReconciler.ensureTenantResources(ctx, tenant)
}

func (r *OpenCodeDeploymentReconciler) validateEnvSecret(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) error {
	name := strings.TrimSpace(deployment.Spec.Runtime.EnvFromSecret)
	if name == "" {
		return nil
	}
	var secret corev1.Secret
	if err := r.Get(ctx, client.ObjectKey{Namespace: deployment.Namespace, Name: name}, &secret); err != nil {
		if apierrors.IsNotFound(err) {
			return fmt.Errorf("runtime envFromSecret %s does not exist in tenant namespace %s", name, deployment.Namespace)
		}
		return err
	}
	if orgID := secret.Labels["opendream.cloud/org-id"]; orgID != deployment.Spec.OrgID {
		return fmt.Errorf("runtime envFromSecret %s belongs to org %s, not %s", name, orgID, deployment.Spec.OrgID)
	}
	if teamID := secret.Labels["opendream.cloud/team-id"]; teamID != "" && teamID != deployment.Spec.TeamID {
		return fmt.Errorf("runtime envFromSecret %s belongs to team %s, not %s", name, teamID, deployment.Spec.TeamID)
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) reconcileDeploymentRunning(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (ctrl.Result, error) {
	if deployment.Spec.Mode == "dedicated" {
		if err := r.ensureDeploymentPVC(ctx, deployment, DesiredOpenCodeDeploymentPVC(deployment)); err != nil {
			return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "failed", "PVCFailed", err.Error())
		}
	}
	requeue, err := r.ensureOpenCodeDeploymentWorkload(ctx, deployment)
	if err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "failed", "WorkloadFailed", err.Error())
	}
	if requeue {
		// Pod specs are mostly immutable. Wait for foreground deletion to finish
		// before recreating the replacement on the next reconciliation.
		return ctrl.Result{Requeue: true}, nil
	}
	if err := r.ensureOpenCodeDeploymentService(ctx, deployment, DesiredOpenCodeDeploymentService(deployment)); err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "failed", "ServiceFailed", err.Error())
	}
	if err := r.ensureOpenCodeDeploymentNetworkPolicy(ctx, deployment, DesiredOpenCodeDeploymentNetworkPolicy(deployment)); err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "failed", "NetworkPolicyFailed", err.Error())
	}
	if deployment.Spec.Mode == "dedicated" {
		if err := r.deletePodIfPresent(ctx, deployment); err != nil {
			return ctrl.Result{}, err
		}
	} else if err := r.deleteDedicatedWorkloadIfPresent(ctx, deployment); err != nil {
		return ctrl.Result{}, err
	}

	phase, reason, message := r.deriveOpenCodeDeploymentPhase(ctx, deployment)
	if err := r.setDeploymentStatus(ctx, deployment, phase, reason, message); err != nil {
		return ctrl.Result{}, err
	}
	if phase != "running" && phase != "degraded" {
		return ctrl.Result{RequeueAfter: 10 * time.Second}, nil
	}
	return ctrl.Result{}, nil
}

func (r *OpenCodeDeploymentReconciler) reconcileDeploymentStopped(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (ctrl.Result, error) {
	if err := r.cleanupRuntimeResources(ctx, deployment); err != nil {
		return ctrl.Result{}, err
	}
	if deployment.Spec.Mode == "dedicated" {
		if pvc := DesiredOpenCodeDeploymentPVC(deployment); pvc != nil {
			if err := r.clearPVCDeletionMarker(ctx, pvc); err != nil {
				return ctrl.Result{}, err
			}
		}
	}
	return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "stopped", "Stopped", "runtime workloads are stopped; dedicated storage is retained")
}

func (r *OpenCodeDeploymentReconciler) reconcileDeploymentDeleting(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (ctrl.Result, error) {
	if err := r.cleanupRuntimeResources(ctx, deployment); err != nil {
		return ctrl.Result{}, err
	}
	done, retainUntil, err := r.applyPVCRetention(ctx, deployment)
	if err != nil {
		return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "failed", "PVCRetentionFailed", err.Error())
	}
	message := "runtime workloads and storage deleted"
	reason := "Deleted"
	if !done {
		reason = "PVCRetained"
		message = fmt.Sprintf("PVC %s retained until %s", OpenCodeDeploymentPVCName(deployment), retainUntil.UTC().Format(time.RFC3339))
		return ctrl.Result{RequeueAfter: durationUntil(retainUntil, time.Now())}, r.setDeploymentStatus(ctx, deployment, "deleted", reason, message)
	}
	return ctrl.Result{}, r.setDeploymentStatus(ctx, deployment, "deleted", reason, message)
}

func (r *OpenCodeDeploymentReconciler) reconcileFinalizer(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (ctrl.Result, error) {
	if !controllerutil.ContainsFinalizer(deployment, workspacev1alpha1.OpenCodeDeploymentFinalizer) {
		return ctrl.Result{}, nil
	}
	if err := r.cleanupRuntimeResources(ctx, deployment); err != nil {
		return ctrl.Result{}, err
	}
	done, retainUntil, err := r.applyPVCRetention(ctx, deployment)
	if err != nil {
		return ctrl.Result{}, err
	}
	if !done {
		_ = r.setDeploymentStatus(ctx, deployment, "deleted", "PVCRetained", fmt.Sprintf("PVC %s retained until %s", OpenCodeDeploymentPVCName(deployment), retainUntil.UTC().Format(time.RFC3339)))
		return ctrl.Result{RequeueAfter: durationUntil(retainUntil, time.Now())}, nil
	}
	_ = r.setDeploymentStatus(ctx, deployment, "deleted", "Deleted", "runtime resources deleted")
	controllerutil.RemoveFinalizer(deployment, workspacev1alpha1.OpenCodeDeploymentFinalizer)
	return ctrl.Result{}, r.Update(ctx, deployment)
}

func durationUntil(until, now time.Time) time.Duration {
	if !until.After(now) {
		return time.Second
	}
	return until.Sub(now)
}

func (r *OpenCodeDeploymentReconciler) cleanupRuntimeResources(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) error {
	if err := r.deleteDedicatedWorkloadIfPresent(ctx, deployment); err != nil {
		return err
	}
	if err := r.deletePodIfPresent(ctx, deployment); err != nil {
		return err
	}
	if err := r.deleteOwnedRuntimeResource(ctx, deployment, &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: OpenCodeDeploymentServiceName(deployment), Namespace: deployment.Namespace}}); err != nil {
		return err
	}
	if err := r.deleteOwnedRuntimeResource(ctx, deployment, &networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: OpenCodeDeploymentNetpolName(deployment), Namespace: deployment.Namespace}}); err != nil {
		return err
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) deleteOwnedRuntimeResource(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, object client.Object) error {
	if err := r.Get(ctx, client.ObjectKeyFromObject(object), object); err != nil {
		if apierrors.IsNotFound(err) {
			return nil
		}
		return err
	}
	if err := assertDeploymentResourceLabels(deployment, object.GetLabels(), object.GetName()); err != nil {
		return err
	}
	if !hasDeploymentControllerReference(object, deployment) {
		return fmt.Errorf("resource %s already exists with a different controller", object.GetName())
	}
	if err := r.Delete(ctx, object); err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) applyPVCRetention(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (bool, time.Time, error) {
	if deployment.Spec.Mode != "dedicated" {
		return true, time.Time{}, nil
	}
	pvc := &corev1.PersistentVolumeClaim{}
	err := r.Get(ctx, client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPVCName(deployment)}, pvc)
	if apierrors.IsNotFound(err) {
		return true, time.Time{}, nil
	}
	if err != nil {
		return false, time.Time{}, err
	}
	if err := assertDeploymentResourceLabels(deployment, pvc.Labels, pvc.Name); err != nil {
		return false, time.Time{}, err
	}
	if deployment.Spec.RetentionPolicy.PVCRetainDays <= 0 {
		if err := r.Delete(ctx, pvc); err != nil && !apierrors.IsNotFound(err) {
			return false, time.Time{}, err
		}
		return true, time.Time{}, nil
	}
	now := time.Now().UTC()
	raw := pvc.Annotations[OpenCodeDeploymentRetainUntilAnnotation]
	if raw != "" {
		parsed, parseErr := time.Parse(time.RFC3339, raw)
		if parseErr == nil {
			if !parsed.After(now) {
				if err := r.Delete(ctx, pvc); err != nil && !apierrors.IsNotFound(err) {
					return false, time.Time{}, err
				}
				return true, time.Time{}, nil
			}
			return false, parsed, nil
		}
	}
	if pvc.Annotations == nil {
		pvc.Annotations = map[string]string{}
	}
	until := now.AddDate(0, 0, int(deployment.Spec.RetentionPolicy.PVCRetainDays))
	pvc.Annotations[OpenCodeDeploymentRetainUntilAnnotation] = until.Format(time.RFC3339)
	pvc.Annotations[OpenCodeDeploymentRetainAnnotation] = "true"
	if err := r.Update(ctx, pvc); err != nil {
		return false, time.Time{}, err
	}
	return false, until, nil
}

func (r *OpenCodeDeploymentReconciler) ensureOpenCodeDeploymentWorkload(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (bool, error) {
	if deployment.Spec.Mode == "dedicated" {
		return false, r.ensureDedicatedWorkload(ctx, deployment, DesiredOpenCodeDeploymentWorkload(deployment))
	}
	return r.ensureSharedPod(ctx, deployment, DesiredOpenCodeDeploymentPod(deployment))
}

func (r *OpenCodeDeploymentReconciler) ensureDedicatedWorkload(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, desired *appsv1.Deployment) error {
	existing := &appsv1.Deployment{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		return r.Create(ctx, desired)
	}
	if err != nil {
		return err
	}
	if err := assertDeploymentResourceLabels(deployment, existing.Labels, existing.Name); err != nil {
		return err
	}
	if !hasDeploymentControllerReference(existing, deployment) {
		return fmt.Errorf("deployment %s already exists with a different controller", existing.Name)
	}
	if !reflect.DeepEqual(existing.Spec.Template.Spec, desired.Spec.Template.Spec) ||
		!reflect.DeepEqual(existing.Spec.Template.Labels, desired.Spec.Template.Labels) ||
		existing.Spec.Strategy != desired.Spec.Strategy ||
		!reflect.DeepEqual(existing.Spec.Selector, desired.Spec.Selector) ||
		existing.Spec.Replicas == nil || *existing.Spec.Replicas != *desired.Spec.Replicas {
		existing.Spec = desired.Spec
		existing.Labels = desired.Labels
		existing.OwnerReferences = desired.OwnerReferences
		return r.Update(ctx, existing)
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) ensureSharedPod(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, desired *corev1.Pod) (bool, error) {
	existing := &corev1.Pod{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		return false, r.Create(ctx, desired)
	}
	if err != nil {
		return false, err
	}
	if err := assertDeploymentResourceLabels(deployment, existing.Labels, existing.Name); err != nil {
		return false, err
	}
	if !hasDeploymentControllerReference(existing, deployment) {
		return false, fmt.Errorf("pod %s already exists with a different controller", existing.Name)
	}
	// Pod specs read back from the API server always include defaulted fields
	// (restartPolicy, dnsPolicy, schedulerName, terminationMessagePath, ...).
	// A raw DeepEqual against desired would never match and would delete/recreate
	// the shared runtime Pod on every reconcile. DeepDerivative only requires
	// fields set by desired to match, while still detecting drift in any managed
	// field.
	if !apiequality.Semantic.DeepDerivative(desired.Spec, existing.Spec) || !reflect.DeepEqual(existing.Labels, desired.Labels) {
		if err := r.Delete(ctx, existing); err != nil && !apierrors.IsNotFound(err) {
			return false, err
		}
		return true, nil
	}
	return false, nil
}

func (r *OpenCodeDeploymentReconciler) ensureOpenCodeDeploymentService(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, desired *corev1.Service) error {
	existing := &corev1.Service{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		return r.Create(ctx, desired)
	}
	if err != nil {
		return err
	}
	if err := assertDeploymentResourceLabels(deployment, existing.Labels, existing.Name); err != nil {
		return err
	}
	if !hasDeploymentControllerReference(existing, deployment) {
		return fmt.Errorf("service %s already exists with a different controller", existing.Name)
	}
	if !reflect.DeepEqual(existing.Spec.Selector, desired.Spec.Selector) || !reflect.DeepEqual(existing.Spec.Ports, desired.Spec.Ports) {
		existing.Spec.Selector = desired.Spec.Selector
		existing.Spec.Ports = desired.Spec.Ports
		existing.Labels = desired.Labels
		return r.Update(ctx, existing)
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) ensureOpenCodeDeploymentNetworkPolicy(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, desired *networkingv1.NetworkPolicy) error {
	existing := &networkingv1.NetworkPolicy{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		return r.Create(ctx, desired)
	}
	if err != nil {
		return err
	}
	if err := assertDeploymentResourceLabels(deployment, existing.Labels, existing.Name); err != nil {
		return err
	}
	if !hasDeploymentControllerReference(existing, deployment) {
		return fmt.Errorf("network policy %s already exists with a different controller", existing.Name)
	}
	if !reflect.DeepEqual(existing.Spec, desired.Spec) || !reflect.DeepEqual(existing.Annotations, desired.Annotations) {
		existing.Spec = desired.Spec
		existing.Annotations = desired.Annotations
		existing.Labels = desired.Labels
		return r.Update(ctx, existing)
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) ensureDeploymentPVC(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, desired *corev1.PersistentVolumeClaim) error {
	existing := &corev1.PersistentVolumeClaim{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		return r.Create(ctx, desired)
	}
	if err != nil {
		return err
	}
	if err := assertDeploymentResourceLabels(deployment, existing.Labels, existing.Name); err != nil {
		return err
	}
	if !persistentVolumeClaimSpecMatches(existing, desired) {
		requested := existing.Spec.Resources.Requests.Storage().String()
		storageClass := ""
		if existing.Spec.StorageClassName != nil {
			storageClass = *existing.Spec.StorageClassName
		}
		return fmt.Errorf("PVC %s has incompatible storage spec (accessModes=%v, storageClassName=%s, size=%s); refusing to adopt it for deployment %s", existing.Name, existing.Spec.AccessModes, storageClass, requested, deployment.Name)
	}
	changed := false
	if existing.Annotations == nil {
		existing.Annotations = map[string]string{}
	}
	for key, value := range desired.Annotations {
		if existing.Annotations[key] != value {
			existing.Annotations[key] = value
			changed = true
		}
	}
	if _, ok := existing.Annotations[OpenCodeDeploymentRetainUntilAnnotation]; ok {
		delete(existing.Annotations, OpenCodeDeploymentRetainUntilAnnotation)
		changed = true
	}
	if changed {
		return r.Update(ctx, existing)
	}
	return nil
}

func persistentVolumeClaimSpecMatches(existing, desired *corev1.PersistentVolumeClaim) bool {
	if !reflect.DeepEqual(existing.Spec.AccessModes, desired.Spec.AccessModes) {
		return false
	}
	existingClass := ""
	if existing.Spec.StorageClassName != nil {
		existingClass = *existing.Spec.StorageClassName
	}
	desiredClass := ""
	if desired.Spec.StorageClassName != nil {
		desiredClass = *desired.Spec.StorageClassName
	}
	if existingClass != desiredClass {
		return false
	}
	existingSize := existing.Spec.Resources.Requests.Storage()
	desiredSize := desired.Spec.Resources.Requests.Storage()
	return existingSize != nil && desiredSize != nil && existingSize.Cmp(*desiredSize) == 0
}

func (r *OpenCodeDeploymentReconciler) clearPVCDeletionMarker(ctx context.Context, desired *corev1.PersistentVolumeClaim) error {
	existing := &corev1.PersistentVolumeClaim{}
	if err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing); err != nil {
		return client.IgnoreNotFound(err)
	}
	if existing.Annotations == nil {
		return nil
	}
	if _, ok := existing.Annotations[OpenCodeDeploymentRetainUntilAnnotation]; !ok {
		return nil
	}
	delete(existing.Annotations, OpenCodeDeploymentRetainUntilAnnotation)
	return r.Update(ctx, existing)
}

func (r *OpenCodeDeploymentReconciler) deleteDedicatedWorkloadIfPresent(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) error {
	obj := &appsv1.Deployment{}
	if err := r.Get(ctx, client.ObjectKey{Name: deployment.Name, Namespace: deployment.Namespace}, obj); err != nil {
		return client.IgnoreNotFound(err)
	}
	if err := assertDeploymentResourceLabels(deployment, obj.Labels, obj.Name); err != nil {
		return err
	}
	if !hasDeploymentControllerReference(obj, deployment) {
		return fmt.Errorf("deployment %s already exists with a different controller", obj.Name)
	}
	if err := r.Delete(ctx, obj); err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) deletePodIfPresent(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) error {
	obj := &corev1.Pod{}
	if err := r.Get(ctx, client.ObjectKey{Name: OpenCodeDeploymentPodName(deployment), Namespace: deployment.Namespace}, obj); err != nil {
		return client.IgnoreNotFound(err)
	}
	if err := assertDeploymentResourceLabels(deployment, obj.Labels, obj.Name); err != nil {
		return err
	}
	if !hasDeploymentControllerReference(obj, deployment) {
		return fmt.Errorf("pod %s already exists with a different controller", obj.Name)
	}
	if err := r.Delete(ctx, obj); err != nil && !apierrors.IsNotFound(err) {
		return err
	}
	return nil
}

func (r *OpenCodeDeploymentReconciler) deriveOpenCodeDeploymentPhase(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment) (string, string, string) {
	if deployment.Spec.Mode == "shared" {
		var pod corev1.Pod
		if err := r.Get(ctx, client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPodName(deployment)}, &pod); err != nil {
			return "deploying", "PodPending", "waiting for the shared runtime pod"
		}
		switch pod.Status.Phase {
		case corev1.PodRunning:
			for _, condition := range pod.Status.Conditions {
				if condition.Type == corev1.PodReady && condition.Status == corev1.ConditionTrue {
					return "running", "PodReady", "shared runtime pod is ready"
				}
			}
			return "deploying", "PodNotReady", "shared runtime pod is running but not ready"
		case corev1.PodFailed:
			return "failed", "PodFailed", firstNonEmpty(pod.Status.Message, "shared runtime pod failed")
		case corev1.PodSucceeded:
			return "failed", "PodTerminated", "shared runtime pod terminated"
		default:
			return "deploying", "PodPending", "waiting for the shared runtime pod"
		}
	}

	var workload appsv1.Deployment
	if err := r.Get(ctx, client.ObjectKey{Namespace: deployment.Namespace, Name: deployment.Name}, &workload); err != nil {
		return "provisioning", "WorkloadPending", "waiting for the dedicated workload"
	}
	replicas := int32(1)
	if workload.Spec.Replicas != nil {
		replicas = *workload.Spec.Replicas
	}
	for _, condition := range workload.Status.Conditions {
		if condition.Type == appsv1.DeploymentReplicaFailure && condition.Status == corev1.ConditionTrue {
			if workload.Status.ReadyReplicas > 0 {
				return "degraded", "ReplicaFailure", condition.Message
			}
			return "failed", "ReplicaFailure", condition.Message
		}
		if condition.Type == appsv1.DeploymentProgressing && condition.Status == corev1.ConditionFalse {
			if workload.Status.ReadyReplicas > 0 {
				return "degraded", firstNonEmpty(condition.Reason, "ProgressDeadlineExceeded"), condition.Message
			}
			return "failed", firstNonEmpty(condition.Reason, "ProgressDeadlineExceeded"), condition.Message
		}
	}
	if workload.Status.ReadyReplicas > 0 && workload.Status.UnavailableReplicas > 0 {
		return "degraded", "PartiallyReady", "some dedicated runtime replicas are unavailable"
	}
	if workload.Status.ReadyReplicas >= replicas && replicas > 0 {
		return "running", "DeploymentReady", "dedicated workload is ready"
	}
	return "deploying", "DeploymentProgressing", "waiting for the dedicated workload to become ready"
}

func (r *OpenCodeDeploymentReconciler) setDeploymentStatus(ctx context.Context, deployment *workspacev1alpha1.OpenCodeDeployment, phase, reason, message string) error {
	accessService, accessPath := "", ""
	if phase == "deploying" || phase == "running" || phase == "degraded" {
		accessService, accessPath = OpenCodeDeploymentAccess(deployment)
	}
	pvcName := ""
	if deployment.Spec.Mode == "dedicated" {
		pvcName = OpenCodeDeploymentPVCName(deployment)
	}
	conditionType := map[string]string{
		"provisioning": "Provisioning",
		"deploying":    "Progressing",
		"running":      "Ready",
		"degraded":     "Degraded",
		"stopped":      "Stopped",
		"failed":       "Failed",
		"deleted":      "Deleted",
	}[phase]
	if conditionType == "" {
		conditionType = "Unknown"
	}

	changed := deployment.Status.Phase != phase ||
		deployment.Status.Reason != reason ||
		deployment.Status.ObservedGeneration != deployment.Generation ||
		deployment.Status.AccessService != accessService ||
		deployment.Status.AccessPath != accessPath ||
		deployment.Status.PVCName != pvcName ||
		len(deployment.Status.Conditions) != 1 ||
		deployment.Status.Conditions[0].Type != conditionType ||
		deployment.Status.Conditions[0].Status != "True" ||
		deployment.Status.Conditions[0].Reason != reason ||
		deployment.Status.Conditions[0].Message != message
	if !changed {
		return nil
	}

	now := metav1.Now()
	deployment.Status.Phase = phase
	deployment.Status.Reason = reason
	deployment.Status.ObservedGeneration = deployment.Generation
	deployment.Status.AccessService = accessService
	deployment.Status.AccessPath = accessPath
	deployment.Status.PVCName = pvcName
	deployment.Status.Conditions = []workspacev1alpha1.Condition{{
		Type:               conditionType,
		Status:             "True",
		Reason:             reason,
		Message:            message,
		LastTransitionTime: now,
	}}
	if err := r.Status().Update(ctx, deployment); err != nil {
		log.FromContext(ctx).V(1).Info("deployment status update failed", "deployment", deployment.Name, "err", err.Error())
		return err
	}
	return nil
}

func hasDeploymentControllerReference(object metav1.Object, deployment *workspacev1alpha1.OpenCodeDeployment) bool {
	for _, ref := range object.GetOwnerReferences() {
		if ref.Controller != nil && *ref.Controller && ref.APIVersion == workspacev1alpha1.SchemeGroupVersion.String() &&
			ref.Kind == workspacev1alpha1.OpenCodeDeploymentKind && ref.Name == deployment.Name &&
			(deployment.UID == "" || ref.UID == deployment.UID) {
			return true
		}
	}
	return false
}

func assertDeploymentResourceLabels(deployment *workspacev1alpha1.OpenCodeDeployment, labels map[string]string, name string) error {
	if labels["opendream.cloud/org-id"] != deployment.Spec.OrgID ||
		labels["opendream.cloud/team-id"] != deployment.Spec.TeamID ||
		labels["opendream.cloud/deployment-id"] != deployment.Spec.DeploymentID {
		return fmt.Errorf("resource %s is not owned by org %s, team %s, deployment %s", name, deployment.Spec.OrgID, deployment.Spec.TeamID, deployment.Spec.DeploymentID)
	}
	return nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}
