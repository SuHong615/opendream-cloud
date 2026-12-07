package controller

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestFakeClientsetTenantResourcesAndPVCReclaim(t *testing.T) {
	ws := sampleWorkspace()
	ws.Namespace = TenantNamespaceName("0123456789abcdef")
	ws.Spec.Owner.OrgID = "0123456789abcdef"

	cs := fake.NewSimpleClientset()
	ctx := context.Background()

	if _, err := cs.CoreV1().Namespaces().Create(ctx, DesiredTenantNamespace(ws.Spec.Owner.OrgID), metav1.CreateOptions{}); err != nil {
		t.Fatalf("create namespace: %v", err)
	}
	if _, err := cs.CoreV1().ResourceQuotas(ws.Namespace).Create(ctx, DesiredResourceQuota(ws), metav1.CreateOptions{}); err != nil {
		t.Fatalf("create quota: %v", err)
	}
	if _, err := cs.CoreV1().LimitRanges(ws.Namespace).Create(ctx, DesiredLimitRange(ws), metav1.CreateOptions{}); err != nil {
		t.Fatalf("create limit range: %v", err)
	}
	if _, err := cs.CoreV1().PersistentVolumeClaims(ws.Namespace).Create(ctx, DesiredPVC(ws), metav1.CreateOptions{}); err != nil {
		t.Fatalf("create pvc: %v", err)
	}

	ns, err := cs.CoreV1().Namespaces().Get(ctx, ws.Namespace, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get namespace: %v", err)
	}
	if ns.Name != "opencode-tenant-01234567" {
		t.Fatalf("unexpected tenant namespace %q", ns.Name)
	}
	if got := ns.Labels["opendream.cloud/org-id"]; got != ws.Spec.Owner.OrgID {
		t.Fatalf("namespace must carry the full org id, got %q", got)
	}
	quota, err := cs.CoreV1().ResourceQuotas(ws.Namespace).Get(ctx, "tenant-quota", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get quota: %v", err)
	}
	if got := quota.Spec.Hard[corev1.ResourceRequestsCPU]; got.String() != "12" {
		t.Fatalf("unexpected tenant CPU quota %s", got.String())
	}
	if _, err := cs.CoreV1().LimitRanges(ws.Namespace).Get(ctx, "workspace-limits", metav1.GetOptions{}); err != nil {
		t.Fatalf("get limit range: %v", err)
	}
	pvc, err := cs.CoreV1().PersistentVolumeClaims(ws.Namespace).Get(ctx, PVCName(ws), metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get pvc: %v", err)
	}
	if pvc.Annotations["opencode.cloud/retain"] != "true" {
		t.Fatalf("PVC must carry the retain annotation")
	}
	if len(pvc.OwnerReferences) != 0 {
		t.Fatalf("PVC must not be garbage-collected with the workspace CR")
	}
}

func TestFakeClientsetRejectsCrossTenantQuotaReuse(t *testing.T) {
	first := sampleWorkspace()
	first.Namespace = TenantNamespaceName("abcdefgh-one")
	first.Spec.Owner.OrgID = "abcdefgh-one"
	second := sampleWorkspace()
	second.Namespace = first.Namespace
	second.Spec.Owner.OrgID = "abcdefgh-two"

	ctx := context.Background()
	cs := fake.NewSimpleClientset(DesiredTenantNamespace(first.Spec.Owner.OrgID), DesiredResourceQuota(first))
	if _, err := cs.CoreV1().Namespaces().Create(ctx, DesiredTenantNamespace(second.Spec.Owner.OrgID), metav1.CreateOptions{}); !apierrors.IsAlreadyExists(err) {
		t.Fatalf("expected namespace prefix collision, got %v", err)
	}
	if _, err := cs.CoreV1().ResourceQuotas(second.Namespace).Create(ctx, DesiredResourceQuota(second), metav1.CreateOptions{}); !apierrors.IsAlreadyExists(err) {
		t.Fatalf("expected quota key collision, got %v", err)
	}
	quota, err := cs.CoreV1().ResourceQuotas(first.Namespace).Get(ctx, "tenant-quota", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get original quota: %v", err)
	}
	if got := quota.Labels["opendream.cloud/org-id"]; got != first.Spec.Owner.OrgID {
		t.Fatalf("quota ownership changed to %q", got)
	}
}

func TestFakeClientsetPodSpecCannotUseHostAccess(t *testing.T) {
	ws := sampleWorkspace()
	pod := DesiredDeployment(ws).Spec.Template.Spec
	if pod.HostNetwork || pod.HostPID || pod.HostIPC {
		t.Fatalf("workspace Pod must not opt into host namespaces")
	}
	for _, volume := range pod.Volumes {
		if volume.HostPath != nil {
			t.Fatalf("workspace Pod must not mount hostPath volumes")
		}
	}
	for _, container := range pod.Containers {
		if container.SecurityContext == nil || container.SecurityContext.Privileged == nil || *container.SecurityContext.Privileged {
			t.Fatalf("workspace container must explicitly disable privileged mode")
		}
	}
}
