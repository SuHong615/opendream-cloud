package controller

import (
	"context"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

func newFakeReconciler(t *testing.T, objs ...client.Object) *Reconciler {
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
		WithStatusSubresource(&workspacev1alpha1.OpencodeWorkspace{}).
		WithObjects(objs...).
		Build()
	return &Reconciler{Client: c, Scheme: scheme, Domain: "example.com"}
}

func getWorkspace(t *testing.T, r *Reconciler, ws *workspacev1alpha1.OpencodeWorkspace) *workspacev1alpha1.OpencodeWorkspace {
	t.Helper()
	var stored workspacev1alpha1.OpencodeWorkspace
	if err := r.Get(context.Background(), client.ObjectKeyFromObject(ws), &stored); err != nil {
		t.Fatalf("get workspace: %v", err)
	}
	return &stored
}

func TestReconcileStoppedRetainsPVCAndDeletesDeployment(t *testing.T) {
	ws := sampleWorkspace()
	ws.Spec.DesiredState = "stopped"
	ws.Finalizers = []string{workspacev1alpha1.Finalizer}
	r := newFakeReconciler(t, ws, DesiredPVC(ws), DesiredDeployment(ws), DesiredService(ws))

	stored := getWorkspace(t, r, ws)
	if _, err := r.reconcileStopped(context.Background(), stored); err != nil {
		t.Fatalf("reconcileStopped: %v", err)
	}

	pvc := &corev1.PersistentVolumeClaim{}
	if err := r.Get(context.Background(), client.ObjectKey{Name: PVCName(ws), Namespace: ws.Namespace}, pvc); err != nil {
		t.Fatalf("PVC must be retained when stopping: %v", err)
	}
	dep := &appsv1.Deployment{}
	if err := r.Get(context.Background(), client.ObjectKey{Name: ws.Name, Namespace: ws.Namespace}, dep); !apierrors.IsNotFound(err) {
		t.Fatalf("deployment must be deleted when stopping, got err=%v", err)
	}
}

func TestReconcileExplicitDeleteWaitsForSnapshotConfirmation(t *testing.T) {
	ws := sampleWorkspace()
	ws.Spec.DesiredState = "deleting"
	ws.Spec.SnapshotConfirmed = false
	ws.Finalizers = []string{workspacev1alpha1.Finalizer}
	r := newFakeReconciler(t, ws, DesiredPVC(ws))

	stored := getWorkspace(t, r, ws)
	if _, err := r.reconcileExplicitDelete(context.Background(), stored); err != nil {
		t.Fatalf("reconcileExplicitDelete: %v", err)
	}

	pvc := &corev1.PersistentVolumeClaim{}
	if err := r.Get(context.Background(), client.ObjectKey{Name: PVCName(ws), Namespace: ws.Namespace}, pvc); err != nil {
		t.Fatalf("PVC must survive until snapshot is confirmed: %v", err)
	}
	phase := getWorkspace(t, r, ws).Status.Phase
	if phase != "Deleting" {
		t.Fatalf("phase must be Deleting while snapshot pending, got %s", phase)
	}
}

func TestReconcileExplicitDeleteRemovesPVCAfterSnapshotConfirmation(t *testing.T) {
	ws := sampleWorkspace()
	ws.Spec.DesiredState = "deleting"
	ws.Spec.SnapshotConfirmed = true
	ws.Finalizers = []string{workspacev1alpha1.Finalizer}
	r := newFakeReconciler(t, ws, DesiredPVC(ws))

	stored := getWorkspace(t, r, ws)
	if _, err := r.reconcileExplicitDelete(context.Background(), stored); err != nil {
		t.Fatalf("reconcileExplicitDelete: %v", err)
	}

	pvc := &corev1.PersistentVolumeClaim{}
	err := r.Get(context.Background(), client.ObjectKey{Name: PVCName(ws), Namespace: ws.Namespace}, pvc)
	if !apierrors.IsNotFound(err) {
		t.Fatalf("PVC must be deleted once snapshot is confirmed, got err=%v", err)
	}
}

func TestEnsureTenantNamespaceRejectsCrossTenantPrefixCollision(t *testing.T) {
	// The namespace already exists for org "abcdefgh-one"; a different org that
	// normalizes to the same first-8-character namespace must be rejected.
	existing := DesiredTenantNamespace("abcdefgh-one")
	ws := sampleWorkspace()
	ws.Namespace = existing.Name
	ws.Spec.Owner.OrgID = "abcdefgh-two"
	r := newFakeReconciler(t, existing)

	if err := r.ensureTenantNamespace(context.Background(), ws); err == nil {
		t.Fatalf("expected prefix collision to be rejected for cross-tenant namespace reuse")
	}
}

func TestEnsureTenantNamespaceRejectsUnlabeledNamespace(t *testing.T) {
	ws := sampleWorkspace()
	ws.Namespace = TenantNamespaceName(ws.Spec.Owner.OrgID)
	unlabeled := DesiredTenantNamespace(ws.Spec.Owner.OrgID)
	unlabeled.Labels = nil
	r := newFakeReconciler(t, unlabeled)

	if err := r.ensureTenantNamespace(context.Background(), ws); err == nil {
		t.Fatalf("expected an unlabeled namespace to be rejected instead of adopted")
	}
}
