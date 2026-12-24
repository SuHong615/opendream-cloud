package controller

import (
	"context"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

func newOpenCodeDeploymentReconciler(t *testing.T, objs ...client.Object) *OpenCodeDeploymentReconciler {
	t.Helper()
	scheme := runtime.NewScheme()
	for _, add := range []func(*runtime.Scheme) error{
		corev1.AddToScheme,
		appsv1.AddToScheme,
		networkingv1.AddToScheme,
		rbacv1.AddToScheme,
		workspacev1alpha1.AddToScheme,
	} {
		if err := add(scheme); err != nil {
			t.Fatalf("register scheme: %v", err)
		}
	}
	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithStatusSubresource(&workspacev1alpha1.OpenCodeDeployment{}, &appsv1.Deployment{}, &corev1.Pod{}).
		WithObjects(objs...).
		Build()
	return &OpenCodeDeploymentReconciler{Client: c, Scheme: scheme}
}

func sampleOpenCodeDeployment(mode string) *workspacev1alpha1.OpenCodeDeployment {
	name := "app-" + mode
	return &workspacev1alpha1.OpenCodeDeployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:       name,
			Namespace:  TenantNamespaceName("org-m4b2b"),
			UID:        types.UID("uid-" + name),
			Finalizers: []string{workspacev1alpha1.OpenCodeDeploymentFinalizer},
		},
		Spec: workspacev1alpha1.OpenCodeDeploymentSpec{
			OrgID:        "org-m4b2b",
			TeamID:       "team-m4b2b",
			DeploymentID: "deployment-" + mode,
			ReleaseID:    "release-m4b2b",
			Mode:         mode,
			Runtime: workspacev1alpha1.OpenCodeDeploymentRuntime{
				Image:       "registry.example/opencode-runtime:test",
				CPU:         "500m",
				Memory:      "512Mi",
				Port:        3000,
				StorageSize: "5Gi",
			},
			RetentionPolicy: workspacev1alpha1.OpenCodeDeploymentRetention{PVCRetainDays: 0},
			NetpolProfile:   OpenCodeDeploymentNetpolShared,
			DesiredState:    "running",
		},
	}
}

func reconcileOpenCodeDeployment(t *testing.T, r *OpenCodeDeploymentReconciler, deployment *workspacev1alpha1.OpenCodeDeployment) ctrl.Result {
	t.Helper()
	result, err := r.Reconcile(context.Background(), ctrl.Request{NamespacedName: client.ObjectKeyFromObject(deployment)})
	if err != nil {
		t.Fatalf("reconcile deployment: %v", err)
	}
	return result
}

func getOpenCodeDeployment(t *testing.T, r *OpenCodeDeploymentReconciler, deployment *workspacev1alpha1.OpenCodeDeployment) *workspacev1alpha1.OpenCodeDeployment {
	t.Helper()
	var stored workspacev1alpha1.OpenCodeDeployment
	if err := r.Get(context.Background(), client.ObjectKeyFromObject(deployment), &stored); err != nil {
		t.Fatalf("get OpenCodeDeployment: %v", err)
	}
	return &stored
}

func tenantNamespaceFixture(deployment *workspacev1alpha1.OpenCodeDeployment) *corev1.Namespace {
	namespace := DesiredTenantNamespace(deployment.Spec.OrgID)
	namespace.Name = deployment.Namespace
	return namespace
}

func assertDeploymentLabels(t *testing.T, deployment *workspacev1alpha1.OpenCodeDeployment, labels map[string]string, kind string) {
	t.Helper()
	if got := labels["opendream.cloud/org-id"]; got != deployment.Spec.OrgID {
		t.Fatalf("%s org label = %q", kind, got)
	}
	if got := labels["opendream.cloud/team-id"]; got != deployment.Spec.TeamID {
		t.Fatalf("%s team label = %q", kind, got)
	}
	if got := labels["opendream.cloud/deployment-id"]; got != deployment.Spec.DeploymentID {
		t.Fatalf("%s deployment label = %q", kind, got)
	}
}

func TestOpenCodeDeploymentDedicatedReconcileCreatesOwnedResources(t *testing.T) {
	t.Setenv("DEPLOYMENT_STORAGE_CLASS", "kind-standard")
	deployment := sampleOpenCodeDeployment("dedicated")
	deployment.Spec.NetpolProfile = OpenCodeDeploymentNetpolDedicated
	r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment)

	// A second pass proves create/read/update reconciliation is idempotent.
	reconcileOpenCodeDeployment(t, r, deployment)
	reconcileOpenCodeDeployment(t, r, deployment)

	var workload appsv1.Deployment
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: deployment.Name}, &workload); err != nil {
		t.Fatalf("get dedicated workload: %v", err)
	}
	var service corev1.Service
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentServiceName(deployment)}, &service); err != nil {
		t.Fatalf("get dedicated service: %v", err)
	}
	var policy networkingv1.NetworkPolicy
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentNetpolName(deployment)}, &policy); err != nil {
		t.Fatalf("get dedicated network policy: %v", err)
	}
	var pvc corev1.PersistentVolumeClaim
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPVCName(deployment)}, &pvc); err != nil {
		t.Fatalf("get dedicated PVC: %v", err)
	}

	for kind, labels := range map[string]map[string]string{
		"deployment":    workload.Labels,
		"service":       service.Labels,
		"networkpolicy": policy.Labels,
		"pvc":           pvc.Labels,
	} {
		assertDeploymentLabels(t, deployment, labels, kind)
	}
	if len(pvc.OwnerReferences) != 0 {
		t.Fatalf("retained PVC must not have an owner reference")
	}
	if pvc.Spec.StorageClassName == nil || *pvc.Spec.StorageClassName != "kind-standard" {
		t.Fatalf("PVC storage class = %v", pvc.Spec.StorageClassName)
	}

	pod := workload.Spec.Template.Spec
	if pod.AutomountServiceAccountToken == nil || *pod.AutomountServiceAccountToken {
		t.Fatalf("dedicated workload must disable service-account token automount")
	}
	if pod.SecurityContext == nil || pod.SecurityContext.RunAsNonRoot == nil || !*pod.SecurityContext.RunAsNonRoot ||
		pod.SecurityContext.SeccompProfile == nil || pod.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatalf("dedicated workload must be non-root with RuntimeDefault seccomp")
	}
	container := pod.Containers[0]
	if container.SecurityContext == nil || container.SecurityContext.AllowPrivilegeEscalation == nil || *container.SecurityContext.AllowPrivilegeEscalation ||
		container.SecurityContext.ReadOnlyRootFilesystem == nil || !*container.SecurityContext.ReadOnlyRootFilesystem ||
		container.SecurityContext.Privileged == nil || *container.SecurityContext.Privileged {
		t.Fatalf("dedicated container is not hardened: %#v", container.SecurityContext)
	}
	if len(container.SecurityContext.Capabilities.Drop) != 1 || container.SecurityContext.Capabilities.Drop[0] != "ALL" {
		t.Fatalf("dedicated container must drop ALL capabilities")
	}

	status := getOpenCodeDeployment(t, r, deployment).Status
	if status.Phase != "deploying" || status.AccessService == "" || status.AccessPath != "/" || status.PVCName == "" {
		t.Fatalf("unexpected dedicated status: %#v", status)
	}
}

func TestOpenCodeDeploymentSharedReconcileUsesMinimalPodWithoutPVC(t *testing.T) {
	deployment := sampleOpenCodeDeployment("shared")
	r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment)

	reconcileOpenCodeDeployment(t, r, deployment)
	reconcileOpenCodeDeployment(t, r, deployment)

	var pod corev1.Pod
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPodName(deployment)}, &pod); err != nil {
		t.Fatalf("get shared pod: %v", err)
	}
	assertDeploymentLabels(t, deployment, pod.Labels, "pod")
	for _, volume := range pod.Spec.Volumes {
		if volume.PersistentVolumeClaim != nil || volume.HostPath != nil {
			t.Fatalf("shared runtime must not mount persistent or host volumes: %#v", volume)
		}
	}
	var workload appsv1.Deployment
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: deployment.Name}, &workload); !apierrors.IsNotFound(err) {
		t.Fatalf("shared mode must not create a Deployment, got %v", err)
	}
	var claimList corev1.PersistentVolumeClaimList
	if err := r.List(context.Background(), &claimList, client.InNamespace(deployment.Namespace), client.MatchingLabels{"opendream.cloud/deployment-id": deployment.Spec.DeploymentID}); err != nil {
		t.Fatalf("list shared PVCs: %v", err)
	}
	if len(claimList.Items) != 0 {
		t.Fatalf("shared mode must not create a PVC")
	}

	status := getOpenCodeDeployment(t, r, deployment).Status
	if status.Phase != "deploying" || status.AccessPath != "/shared-runtime/"+deployment.Spec.DeploymentID+"/" || status.AccessService == "" || status.PVCName != "" {
		t.Fatalf("unexpected shared status: %#v", status)
	}
}

func TestOpenCodeDeploymentSharedReconcileKeepsServerDefaultedPod(t *testing.T) {
	deployment := sampleOpenCodeDeployment("shared")
	namespace := tenantNamespaceFixture(deployment)
	existing := DesiredOpenCodeDeploymentPod(deployment)
	existing.ResourceVersion = "1"
	// Simulate API-server defaults that are absent from the desired Pod spec.
	existing.Spec.RestartPolicy = corev1.RestartPolicyAlways
	existing.Spec.DNSPolicy = corev1.DNSClusterFirst
	existing.Spec.SchedulerName = corev1.DefaultSchedulerName
	existing.Spec.Containers[0].TerminationMessagePath = corev1.TerminationMessagePathDefault
	existing.Spec.Containers[0].TerminationMessagePolicy = corev1.TerminationMessageReadFile

	r := newOpenCodeDeploymentReconciler(t, namespace, deployment, existing)
	reconcileOpenCodeDeployment(t, r, deployment)

	var pod corev1.Pod
	if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPodName(deployment)}, &pod); err != nil {
		t.Fatalf("shared pod must not be deleted when only server-defaulted fields differ: %v", err)
	}
	if pod.Spec.RestartPolicy != corev1.RestartPolicyAlways || pod.Spec.SchedulerName != corev1.DefaultSchedulerName {
		t.Fatalf("reconcile must preserve existing defaulted pod spec: %#v", pod.Spec)
	}
}

func TestOpenCodeDeploymentStatusDerivation(t *testing.T) {
	deployment := sampleOpenCodeDeployment("dedicated")
	r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment)
	reconcileOpenCodeDeployment(t, r, deployment)

	phase, _, _ := r.deriveOpenCodeDeploymentPhase(context.Background(), deployment)
	if phase != "deploying" {
		t.Fatalf("new workload phase = %s, want deploying", phase)
	}

	for _, tc := range []struct {
		name   string
		status appsv1.DeploymentStatus
		phase  string
		reason string
	}{
		{name: "running", status: appsv1.DeploymentStatus{ReadyReplicas: 1}, phase: "running", reason: "DeploymentReady"},
		{name: "degraded", status: appsv1.DeploymentStatus{ReadyReplicas: 1, UnavailableReplicas: 1}, phase: "degraded", reason: "PartiallyReady"},
		{name: "failed", status: appsv1.DeploymentStatus{Conditions: []appsv1.DeploymentCondition{{Type: appsv1.DeploymentReplicaFailure, Status: corev1.ConditionTrue, Reason: "ReplicaFailure", Message: "image pull failed"}}}, phase: "failed", reason: "ReplicaFailure"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var workload appsv1.Deployment
			if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: deployment.Name}, &workload); err != nil {
				t.Fatalf("get workload: %v", err)
			}
			workload.Status = tc.status
			if err := r.Status().Update(context.Background(), &workload); err != nil {
				t.Fatalf("update workload status: %v", err)
			}
			reconcileOpenCodeDeployment(t, r, deployment)
			got := getOpenCodeDeployment(t, r, deployment).Status
			if got.Phase != tc.phase || got.Reason != tc.reason {
				t.Fatalf("status = %s/%s, want %s/%s", got.Phase, got.Reason, tc.phase, tc.reason)
			}
		})
	}
}

func TestOpenCodeDeploymentPVCRetentionDeleteAndDelayedDeletion(t *testing.T) {
	t.Setenv("DEPLOYMENT_STORAGE_CLASS", "kind-standard")

	t.Run("immediate", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("dedicated")
		r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment)
		reconcileOpenCodeDeployment(t, r, deployment)
		stored := getOpenCodeDeployment(t, r, deployment)
		stored.Spec.DesiredState = "deleting"
		if err := r.Update(context.Background(), stored); err != nil {
			t.Fatalf("mark deleting: %v", err)
		}
		reconcileOpenCodeDeployment(t, r, deployment)
		var pvc corev1.PersistentVolumeClaim
		err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPVCName(deployment)}, &pvc)
		if !apierrors.IsNotFound(err) {
			t.Fatalf("PVC must be deleted immediately, got %v", err)
		}
	})

	t.Run("delayed", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("dedicated")
		r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment)
		reconcileOpenCodeDeployment(t, r, deployment)
		stored := getOpenCodeDeployment(t, r, deployment)
		stored.Spec.DesiredState = "deleting"
		stored.Spec.RetentionPolicy.PVCRetainDays = 7
		if err := r.Update(context.Background(), stored); err != nil {
			t.Fatalf("mark deleting with retention: %v", err)
		}
		result := reconcileOpenCodeDeployment(t, r, deployment)
		if result.RequeueAfter <= 0 {
			t.Fatalf("retained PVC reconciliation must requeue")
		}
		var pvc corev1.PersistentVolumeClaim
		if err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPVCName(deployment)}, &pvc); err != nil {
			t.Fatalf("PVC must be retained: %v", err)
		}
		if pvc.Annotations[OpenCodeDeploymentRetainUntilAnnotation] == "" {
			t.Fatalf("retained PVC must record retain-until")
		}
		pvc.Annotations[OpenCodeDeploymentRetainUntilAnnotation] = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
		if err := r.Update(context.Background(), &pvc); err != nil {
			t.Fatalf("expire PVC retention: %v", err)
		}
		reconcileOpenCodeDeployment(t, r, deployment)
		err := r.Get(context.Background(), client.ObjectKey{Namespace: deployment.Namespace, Name: OpenCodeDeploymentPVCName(deployment)}, &pvc)
		if !apierrors.IsNotFound(err) {
			t.Fatalf("expired PVC must be deleted, got %v", err)
		}
	})
}

func TestOpenCodeDeploymentRejectsCrossTenantAndIncompatibleResources(t *testing.T) {
	t.Setenv("DEPLOYMENT_STORAGE_CLASS", "kind-standard")

	t.Run("namespace owner", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("dedicated")
		namespace := tenantNamespaceFixture(deployment)
		namespace.Labels["opendream.cloud/org-id"] = "org-other"
		r := newOpenCodeDeploymentReconciler(t, namespace, deployment)
		reconcileOpenCodeDeployment(t, r, deployment)
		status := getOpenCodeDeployment(t, r, deployment).Status
		if status.Phase != "failed" || status.Reason != "TenantNamespaceConflict" {
			t.Fatalf("unexpected cross-tenant namespace status: %#v", status)
		}
	})

	t.Run("runtime secret owner", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("shared")
		deployment.Spec.Runtime.EnvFromSecret = "runtime-secret"
		secret := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "runtime-secret", Namespace: deployment.Namespace, Labels: map[string]string{"opendream.cloud/org-id": "org-other"}},
		}
		r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment, secret)
		reconcileOpenCodeDeployment(t, r, deployment)
		status := getOpenCodeDeployment(t, r, deployment).Status
		if status.Phase != "failed" || status.Reason != "RuntimeSecretInvalid" {
			t.Fatalf("unexpected cross-tenant secret status: %#v", status)
		}
	})

	t.Run("pvc tenant label and spec", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("dedicated")
		pvc := DesiredOpenCodeDeploymentPVC(deployment)
		pvc.Labels["opendream.cloud/team-id"] = "team-other"
		r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment, pvc)
		reconcileOpenCodeDeployment(t, r, deployment)
		status := getOpenCodeDeployment(t, r, deployment).Status
		if status.Phase != "failed" || status.Reason != "PVCFailed" {
			t.Fatalf("unexpected cross-tenant PVC status: %#v", status)
		}
	})

	t.Run("incompatible pvc spec", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("dedicated")
		pvc := DesiredOpenCodeDeploymentPVC(deployment)
		otherClass := "other-class"
		pvc.Spec.StorageClassName = &otherClass
		r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment, pvc)
		reconcileOpenCodeDeployment(t, r, deployment)
		status := getOpenCodeDeployment(t, r, deployment).Status
		if status.Phase != "failed" || status.Reason != "PVCFailed" {
			t.Fatalf("unexpected incompatible PVC status: %#v", status)
		}
	})

	t.Run("foreign controller owner", func(t *testing.T) {
		deployment := sampleOpenCodeDeployment("dedicated")
		foreign := true
		workload := DesiredOpenCodeDeploymentWorkload(deployment)
		workload.OwnerReferences = []metav1.OwnerReference{{
			APIVersion: workspacev1alpha1.SchemeGroupVersion.String(),
			Kind:       workspacev1alpha1.OpenCodeDeploymentKind,
			Name:       "different-deployment",
			UID:        types.UID("different-uid"),
			Controller: &foreign,
		}}
		r := newOpenCodeDeploymentReconciler(t, tenantNamespaceFixture(deployment), deployment, workload)
		reconcileOpenCodeDeployment(t, r, deployment)
		status := getOpenCodeDeployment(t, r, deployment).Status
		if status.Phase != "failed" || status.Reason != "WorkloadFailed" {
			t.Fatalf("unexpected foreign owner status: %#v", status)
		}
	})
}
