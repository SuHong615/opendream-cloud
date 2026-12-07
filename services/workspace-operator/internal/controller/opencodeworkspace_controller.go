package controller

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/record"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/log"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

// Reconciler  OpencodeWorkspace 鏀舵暃涓哄伐浣滃尯璧勬簮
type Reconciler struct {
	client.Client
	Scheme   *runtime.Scheme
	Recorder record.EventRecorder
	// Domain 鏄伐浣滃尯瀛愬煙鍚嶅悗缂€锛堝 example.com  <name>.ws.example.com锛?
	Domain string
}

// Reconcile 瀹炵幇 controller-runtime  Reconcile
func (r *Reconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {

	var ws workspacev1alpha1.OpencodeWorkspace
	if err := r.Get(ctx, req.NamespacedName, &ws); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	if ws.Spec.Owner.OrgID == "" {
		r.setPhase(ctx, &ws, "Error", "OrgIDRequired", "spec.owner.orgId is required for tenant isolation")
		return ctrl.Result{}, nil
	}
	expectedNamespace := TenantNamespaceName(ws.Spec.Owner.OrgID)
	if ws.Namespace != expectedNamespace {
		r.setPhase(ctx, &ws, "Error", "TenantNamespaceMismatch", fmt.Sprintf("workspace must run in %s", expectedNamespace))
		return ctrl.Result{}, nil
	}
	if err := r.ensureTenantNamespace(ctx, &ws); err != nil {
		r.setPhase(ctx, &ws, "Error", "TenantNamespaceConflict", err.Error())
		return ctrl.Result{}, err
	}
	if err := r.ensureTenantResources(ctx, &ws); err != nil {
		r.setPhase(ctx, &ws, "Error", "TenantResourcesFailed", err.Error())
		return ctrl.Result{}, err
	}

	if !ws.DeletionTimestamp.IsZero() {
		return r.reconcileDeletionTimestamp(ctx, &ws)
	}

	if ws.Spec.Size != workspacev1alpha1.Size4C8G {
		r.setPhase(ctx, &ws, "Error", "UnsupportedSize", fmt.Sprintf("size %q is not supported; only %s", ws.Spec.Size, workspacev1alpha1.Size4C8G))
		r.event(&ws, corev1.EventTypeWarning, "UnsupportedSize", ws.Spec.Size)
		return ctrl.Result{}, nil
	}

	if !controllerutil.ContainsFinalizer(&ws, workspacev1alpha1.Finalizer) {
		controllerutil.AddFinalizer(&ws, workspacev1alpha1.Finalizer)
		if err := r.Update(ctx, &ws); err != nil {
			return ctrl.Result{}, err
		}
	}

	switch strings.ToLower(strings.TrimSpace(ws.Spec.DesiredState)) {
	case "", "running":
		return r.reconcileRunning(ctx, &ws)
	case "stopped":
		return r.reconcileStopped(ctx, &ws)
	case "deleting":
		return r.reconcileExplicitDelete(ctx, &ws)
	default:
		r.setPhase(ctx, &ws, "Error", "UnsupportedDesiredState", fmt.Sprintf("desiredState %q must be running, stopped or deleting", ws.Spec.DesiredState))
		return ctrl.Result{}, nil
	}
}

// SetupWithManager 娉ㄥ唽 controller
func (r *Reconciler) SetupWithManager(mgr ctrl.Manager) error {
	if r.Domain == "" {
		r.Domain = envOr("WORKSPACE_DOMAIN", "example.com")
	}
	if r.Recorder == nil {
		r.Recorder = mgr.GetEventRecorderFor("workspace-operator")
	}
	return ctrl.NewControllerManagedBy(mgr).
		For(&workspacev1alpha1.OpencodeWorkspace{}).
		Owns(&appsv1.Deployment{}).
		Owns(&corev1.PersistentVolumeClaim{}).
		Owns(&corev1.Service{}).
		Owns(&networkingv1.NetworkPolicy{}).
		Complete(r)
}

func (r *Reconciler) reconcileRunning(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) (ctrl.Result, error) {
	// PVC 鍏堜簬 Pod锛圵aitForFirstConsumer锛夈€俥mptyDir 妯″紡璺宠繃 PVC
	if ws.Spec.Persistence.Mode != "emptyDir" {
		if err := r.ensurePVC(ctx, ws, DesiredPVC(ws)); err != nil {
			r.setPhase(ctx, ws, "Error", "PVCFailed", err.Error())
			return ctrl.Result{}, err
		}
	}
	if err := r.ensureDeployment(ctx, ws, DesiredDeployment(ws)); err != nil {
		r.setPhase(ctx, ws, "Error", "DeploymentFailed", err.Error())
		return ctrl.Result{}, err
	}
	if err := r.ensureService(ctx, ws, DesiredService(ws)); err != nil {
		r.setPhase(ctx, ws, "Error", "ServiceFailed", err.Error())
		return ctrl.Result{}, err
	}
	for _, np := range DesiredNetworkPolicies(ws) {
		if err := r.ensureNetworkPolicy(ctx, ws, np); err != nil {
			r.setPhase(ctx, ws, "Error", "NetworkPolicyFailed", err.Error())
			return ctrl.Result{}, err
		}
	}

	current := &appsv1.Deployment{}
	depErr := r.Get(ctx, client.ObjectKeyFromObject(DesiredDeployment(ws)), current)
	phase, reason, msg := "Provisioning", "PVCBound", "waiting for pod readiness"
	if depErr == nil && current.Status.ReadyReplicas > 0 {
		phase, reason, msg = "Ready", "PodReady", "workspace is ready"
	}
	r.setStatus(ctx, ws, phase, "Ready", reason, msg)
	log.FromContext(ctx).V(1).Info("reconciled", "workspace", ws.Name, "phase", phase)
	if phase == "Ready" {
		return ctrl.Result{RequeueAfter: 5 * time.Minute}, nil
	}
	return ctrl.Result{RequeueAfter: 5 * time.Second}, nil
}

func (r *Reconciler) reconcileStopped(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) (ctrl.Result, error) {
	if ws.Spec.Persistence.Mode != "emptyDir" {
		if err := r.ensurePVC(ctx, ws, DesiredPVC(ws)); err != nil {
			return ctrl.Result{}, err
		}
	}
	if err := r.deleteWorkload(ctx, ws); err != nil {
		r.setPhase(ctx, ws, "Error", "StopFailed", err.Error())
		return ctrl.Result{}, err
	}
	r.setStatus(ctx, ws, "Stopped", "Stopped", "WorkloadRemoved", "workload stopped; persistent data retained")
	return ctrl.Result{RequeueAfter: 10 * time.Minute}, nil
}

func (r *Reconciler) reconcileExplicitDelete(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) (ctrl.Result, error) {
	complete, err := r.cleanupForDeletion(ctx, ws)
	if err != nil {
		r.setPhase(ctx, ws, "Error", "DeleteFailed", err.Error())
		return ctrl.Result{}, err
	}
	if !complete {
		r.setStatus(ctx, ws, "Deleting", "SnapshotPending", "SnapshotPending", "waiting for snapshot confirmation before deleting persistent data")
		return ctrl.Result{RequeueAfter: 5 * time.Second}, nil
	}
	r.setStatus(ctx, ws, "Deleted", "Deleted", "ResourcesDeleted", "workload and persistent data deleted")
	return ctrl.Result{}, nil
}

func (r *Reconciler) reconcileDeletionTimestamp(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) (ctrl.Result, error) {
	if !controllerutil.ContainsFinalizer(ws, workspacev1alpha1.Finalizer) {
		return ctrl.Result{}, nil
	}
	complete, err := r.cleanupForDeletion(ctx, ws)
	if err != nil {
		r.setPhase(ctx, ws, "Error", "DeleteFailed", err.Error())
		return ctrl.Result{}, err
	}
	if !complete {
		r.setStatus(ctx, ws, "Deleting", "SnapshotPending", "SnapshotPending", "waiting for snapshot confirmation before deleting persistent data")
		return ctrl.Result{RequeueAfter: 5 * time.Second}, nil
	}
	controllerutil.RemoveFinalizer(ws, workspacev1alpha1.Finalizer)
	if err := r.Update(ctx, ws); err != nil {
		return ctrl.Result{}, err
	}
	r.event(ws, corev1.EventTypeNormal, "WorkspaceFinalized", "workload and PVC deletion confirmed")
	return ctrl.Result{}, nil
}

// cleanupForDeletion removes runtime resources immediately and PVC only after snapshotConfirmed.
// It returns true only when it is safe to finalize/delete the CR.
func (r *Reconciler) cleanupForDeletion(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) (bool, error) {
	if err := r.deleteWorkload(ctx, ws); err != nil {
		return false, err
	}
	if ws.Spec.Persistence.Mode == "emptyDir" {
		return true, nil
	}
	if !ws.Spec.SnapshotConfirmed {
		return false, nil
	}
	pvc := &corev1.PersistentVolumeClaim{ObjectMeta: metav1.ObjectMeta{Name: PVCName(ws), Namespace: ws.Namespace}}
	if err := r.Delete(ctx, pvc); err != nil && !apierrors.IsNotFound(err) {
		return false, err
	}
	r.event(ws, corev1.EventTypeNormal, "PVCDeleted", "snapshot confirmed; deleting workspace PVC")
	return true, nil
}

func (r *Reconciler) deleteWorkload(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) error {
	objects := []client.Object{
		&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: ws.Name, Namespace: ws.Namespace}},
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: ws.Name, Namespace: ws.Namespace}},
	}
	// Keep the tenant default-deny policy when a single workspace stops or is deleted.
	objects = append(objects, &networkingv1.NetworkPolicy{ObjectMeta: metav1.ObjectMeta{Name: ws.Name + "-allow", Namespace: ws.Namespace}})
	for _, obj := range objects {
		if err := r.Delete(ctx, obj); err != nil && !apierrors.IsNotFound(err) {
			return err
		}
	}
	return nil
}

func (r *Reconciler) ensureTenantNamespace(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) error {
	desired := DesiredTenantNamespace(ws.Spec.Owner.OrgID)
	existing := &corev1.Namespace{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		if err := r.Create(ctx, desired); err != nil {
			return err
		}
		r.event(ws, corev1.EventTypeNormal, "TenantNamespaceCreated", desired.Name)
		return nil
	}
	if err != nil {
		return err
	}
	if got := existing.Labels["opendream.cloud/org-id"]; got != "" && got != ws.Spec.Owner.OrgID {
		return fmt.Errorf("namespace %s is already owned by org %s; refusing prefix collision for %s", existing.Name, got, ws.Spec.Owner.OrgID)
	}
	if existing.Labels == nil {
		existing.Labels = map[string]string{}
	}
	changed := false
	for k, v := range desired.Labels {
		if existing.Labels[k] != v {
			existing.Labels[k] = v
			changed = true
		}
	}
	if changed {
		if err := r.Update(ctx, existing); err != nil {
			return err
		}
	}
	return nil
}

func (r *Reconciler) ensureTenantResources(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace) error {
	policies := DesiredNetworkPolicies(ws)
	if err := r.ensureNetworkPolicy(ctx, ws, policies[0]); err != nil {
		return err
	}

	quota := DesiredResourceQuota(ws)
	existingQuota := &corev1.ResourceQuota{}
	if err := r.Get(ctx, client.ObjectKeyFromObject(quota), existingQuota); apierrors.IsNotFound(err) {
		if err := r.Create(ctx, quota); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if !reflect.DeepEqual(existingQuota.Spec.Hard, quota.Spec.Hard) {
		existingQuota.Spec.Hard = quota.Spec.Hard
		if err := r.Update(ctx, existingQuota); err != nil {
			return err
		}
	}

	limit := DesiredLimitRange(ws)
	existingLimit := &corev1.LimitRange{}
	if err := r.Get(ctx, client.ObjectKeyFromObject(limit), existingLimit); apierrors.IsNotFound(err) {
		if err := r.Create(ctx, limit); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if !reflect.DeepEqual(existingLimit.Spec, limit.Spec) {
		existingLimit.Spec = limit.Spec
		if err := r.Update(ctx, existingLimit); err != nil {
			return err
		}
	}

	sa := DesiredServiceAccount(ws)
	existingSA := &corev1.ServiceAccount{}
	if err := r.Get(ctx, client.ObjectKeyFromObject(sa), existingSA); apierrors.IsNotFound(err) {
		if err := r.Create(ctx, sa); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}

	role := DesiredRole(ws)
	existingRole := &rbacv1.Role{}
	if err := r.Get(ctx, client.ObjectKeyFromObject(role), existingRole); apierrors.IsNotFound(err) {
		if err := r.Create(ctx, role); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if !reflect.DeepEqual(existingRole.Rules, role.Rules) {
		existingRole.Rules = role.Rules
		if err := r.Update(ctx, existingRole); err != nil {
			return err
		}
	}

	binding := DesiredRoleBinding(ws)
	existingBinding := &rbacv1.RoleBinding{}
	if err := r.Get(ctx, client.ObjectKeyFromObject(binding), existingBinding); apierrors.IsNotFound(err) {
		if err := r.Create(ctx, binding); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	return nil
}

func (r *Reconciler) ensurePVC(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, desired *corev1.PersistentVolumeClaim) error {
	existing := &corev1.PersistentVolumeClaim{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		if err := r.Create(ctx, desired); err != nil {
			return err
		}
		r.event(ws, corev1.EventTypeNormal, "PVCCreated", desired.Name)
		return nil
	}
	if err != nil {
		return err
	}
	// 绋虫€佸箓绛夛細涓嶅垹闄ゃ€佷笉缂╁銆佷笉鏀瑰凡瀛樺湪 PVC  accessMode/StorageClass
	if existing.Annotations == nil {
		existing.Annotations = map[string]string{}
	}
	if existing.Annotations["opencode.cloud/retain"] != "true" {
		existing.Annotations["opencode.cloud/retain"] = "true"
		return r.Update(ctx, existing)
	}
	return nil
}

func (r *Reconciler) ensureDeployment(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, desired *appsv1.Deployment) error {
	existing := &appsv1.Deployment{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		if err := r.Create(ctx, desired); err != nil {
			return err
		}
		r.event(ws, corev1.EventTypeNormal, "DeploymentCreated", desired.Name)
		return nil
	}
	if err != nil {
		return err
	}
	// 婕傜Щ淇锛氬畬 PodSpec 鏀舵暃锛岄樆 hostNetwork/privileged/hostPath 绛夊畨鍏ㄩ厤缃紓绉?
	changed := !reflect.DeepEqual(existing.Spec.Template.Spec, desired.Spec.Template.Spec) ||
		!reflect.DeepEqual(existing.Spec.Template.Labels, desired.Spec.Template.Labels) ||
		existing.Spec.Strategy.Type != desired.Spec.Strategy.Type
	if changed {
		existing.Spec.Template.Spec = desired.Spec.Template.Spec
		existing.Spec.Template.Labels = desired.Spec.Template.Labels
		existing.Spec.Strategy = desired.Spec.Strategy
		existing.Labels = desired.Labels
		if err := r.Update(ctx, existing); err != nil {
			return err
		}
		r.event(ws, corev1.EventTypeNormal, "DriftRepaired", desired.Name)
	}
	return nil
}

func (r *Reconciler) ensureService(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, desired *corev1.Service) error {
	existing := &corev1.Service{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		if err := r.Create(ctx, desired); err != nil {
			return err
		}
		r.event(ws, corev1.EventTypeNormal, "ServiceCreated", desired.Name)
		return nil
	}
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(existing.Spec.Selector, desired.Spec.Selector) || !reflect.DeepEqual(existing.Spec.Ports, desired.Spec.Ports) {
		existing.Spec.Selector = desired.Spec.Selector
		existing.Spec.Ports = desired.Spec.Ports
		return r.Update(ctx, existing)
	}
	return nil
}

func (r *Reconciler) ensureNetworkPolicy(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, desired *networkingv1.NetworkPolicy) error {
	existing := &networkingv1.NetworkPolicy{}
	err := r.Get(ctx, client.ObjectKeyFromObject(desired), existing)
	if apierrors.IsNotFound(err) {
		if err := r.Create(ctx, desired); err != nil {
			return err
		}
		r.event(ws, corev1.EventTypeNormal, "NetworkPolicyCreated", desired.Name)
		return nil
	}
	if err != nil {
		return err
	}
	if !reflect.DeepEqual(existing.Spec, desired.Spec) {
		existing.Spec = desired.Spec
		return r.Update(ctx, existing)
	}
	return nil
}

func (r *Reconciler) setPhase(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, phase, reason, message string) {
	r.setStatus(ctx, ws, phase, "", reason, message)
}

// setReadyStatus  phase/url/conditions锛堝啿绐佹椂 requeue 鐢变笂灞傚鐞嗭級
func (r *Reconciler) setReadyStatus(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, phase, condType, reason, message string) {
	r.setStatus(ctx, ws, phase, condType, reason, message)
}

func (r *Reconciler) setStatus(ctx context.Context, ws *workspacev1alpha1.OpencodeWorkspace, phase, condType, reason, message string) {
	if ws.Status.Phase == phase && ws.Status.ObservedGeneration == ws.Generation && reason == statusReason(ws) {
		return
	}
	ws.Status.Phase = phase
	ws.Status.URL = WorkspaceURL(ws, r.Domain)
	ws.Status.ServiceName = ws.Name
	if ws.Spec.Persistence.Mode != "emptyDir" {
		ws.Status.PVCName = PVCName(ws)
	}
	ws.Status.ObservedGeneration = ws.Generation
	now := metav1.Now()
	conditions := make([]workspacev1alpha1.Condition, 0, 1)
	if condType != "" {
		conditions = append(conditions, workspacev1alpha1.Condition{
			Type:               condType,
			Status:             "True",
			Reason:             reason,
			Message:            message,
			LastTransitionTime: now,
		})
	}
	ws.Status.Conditions = conditions
	if err := r.Status().Update(ctx, ws); err != nil {
		log.FromContext(ctx).V(1).Info("status update failed", "workspace", ws.Name, "err", err.Error())
	}
}

func statusReason(ws *workspacev1alpha1.OpencodeWorkspace) string {
	if len(ws.Status.Conditions) == 0 {
		return ""
	}
	return ws.Status.Conditions[0].Reason
}

func (r *Reconciler) event(ws *workspacev1alpha1.OpencodeWorkspace, eventType, reason, message string) {
	if r.Recorder != nil {
		r.Recorder.Event(ws, eventType, reason, message)
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
