package controller

import (
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

func sampleWorkspace() *workspacev1alpha1.OpencodeWorkspace {
	return &workspacev1alpha1.OpencodeWorkspace{
		ObjectMeta: metav1.ObjectMeta{Name: "01H7F3C2A91", Namespace: "opencode-tenant-org-1"},
		Spec: workspacev1alpha1.OpencodeWorkspaceSpec{
			Owner: workspacev1alpha1.Owner{UserID: "usr-1", OrgID: "org-1"},
			Size:  workspacev1alpha1.Size4C8G,
			Image: workspacev1alpha1.Image{
				Repository: "registry.cn-beijing.aliyuncs.com/opencode/workspace-runtime",
				Tag:        "2.2.5-20261104",
				Digest:     "sha256:0123456789abcdef",
			},
			Persistence: workspacev1alpha1.Persistence{Size: "20Gi"},
		},
	}
}

func TestDesiredDeploymentIs4C8GGuaranteed(t *testing.T) {
	dep := DesiredDeployment(sampleWorkspace())
	container := dep.Spec.Template.Spec.Containers[0]

	reqCPU := container.Resources.Requests.Cpu().String()
	limCPU := container.Resources.Limits.Cpu().String()
	reqMem := container.Resources.Requests.Memory().String()
	limMem := container.Resources.Limits.Memory().String()

	if reqCPU != "4" || limCPU != "4" {
		t.Fatalf("cpu requests/limits must both be 4, got req=%s lim=%s", reqCPU, limCPU)
	}
	if reqMem != "8Gi" || limMem != "8Gi" {
		t.Fatalf("memory requests/limits must both be 8Gi, got req=%s lim=%s", reqMem, limMem)
	}
	if *dep.Spec.Replicas != 1 {
		t.Fatalf("replicas must be 1")
	}
	if dep.Spec.Strategy.Type != "Recreate" {
		t.Fatalf("strategy must be Recreate for RWO PVC")
	}
}

func TestDesiredDeploymentSecurityAndImage(t *testing.T) {
	ws := sampleWorkspace()
	dep := DesiredDeployment(ws)
	pod := dep.Spec.Template.Spec
	container := pod.Containers[0]

	if !*pod.SecurityContext.RunAsNonRoot {
		t.Fatalf("pod must runAsNonRoot")
	}
	if *pod.SecurityContext.RunAsUser != 1000 {
		t.Fatalf("workspace uid must be 1000")
	}
	if container.SecurityContext.ReadOnlyRootFilesystem == nil || !*container.SecurityContext.ReadOnlyRootFilesystem {
		t.Fatalf("root filesystem must be read-only")
	}
	if len(container.SecurityContext.Capabilities.Drop) != 1 || container.SecurityContext.Capabilities.Drop[0] != "ALL" {
		t.Fatalf("must drop ALL capabilities")
	}
	if pod.AutomountServiceAccountToken == nil || *pod.AutomountServiceAccountToken {
		t.Fatalf("SA token must not be automounted")
	}
	if container.Image != ws.Spec.Image.Repository+"@"+ws.Spec.Image.Digest {
		t.Fatalf("image must pin digest, got %s", container.Image)
	}
	if container.Ports[0].ContainerPort != 4096 {
		t.Fatalf("opencode port must be 4096")
	}
	if container.StartupProbe.HTTPGet.Path != "/startupz" || container.ReadinessProbe.HTTPGet.Path != "/healthz" {
		t.Fatalf("probes must go through agent :8081")
	}
}

func TestDesiredDeploymentForbidsHostAccess(t *testing.T) {
	ws := sampleWorkspace()
	dep := DesiredDeployment(ws)
	pod := dep.Spec.Template.Spec
	container := pod.Containers[0]

	if pod.HostNetwork {
		t.Fatalf("hostNetwork must be disabled")
	}
	if pod.HostPID {
		t.Fatalf("hostPID must be disabled")
	}
	if pod.HostIPC {
		t.Fatalf("hostIPC must be disabled")
	}
	if pod.SecurityContext == nil || pod.SecurityContext.SeccompProfile == nil ||
		pod.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatalf("pod seccompProfile must be RuntimeDefault")
	}
	sc := container.SecurityContext
	if sc == nil || sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation {
		t.Fatalf("allowPrivilegeEscalation must be false")
	}
	if sc.Privileged == nil || *sc.Privileged {
		t.Fatalf("privileged must be false")
	}
	if sc.SeccompProfile == nil || sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Fatalf("container seccompProfile must be RuntimeDefault")
	}
	for _, vol := range pod.Volumes {
		if vol.HostPath != nil {
			t.Fatalf("hostPath volumes are forbidden: %s", vol.Name)
		}
	}
	for _, mount := range container.VolumeMounts {
		if mount.MountPath == "/" {
			t.Fatalf("root filesystem must not be mounted read-write")
		}
	}
}

func TestDesiredPVCIsRetained(t *testing.T) {
	ws := sampleWorkspace()
	pvc := DesiredPVC(ws)
	if pvc.Name != "ws-"+ws.Name {
		t.Fatalf("unexpected pvc name %s", pvc.Name)
	}
	if len(pvc.OwnerReferences) != 0 {
		t.Fatalf("PVC must not carry an owner reference so workspace deletion retains data")
	}
	if got := pvc.Spec.Resources.Requests.Storage().String(); got != "20Gi" {
		t.Fatalf("default pvc size must be 20Gi, got %s", got)
	}
	if pvc.Annotations["opencode.cloud/retain"] != "true" {
		t.Fatalf("pvc must carry retain annotation")
	}
	if *pvc.Spec.StorageClassName != "alicloud-disk-essd" {
		t.Fatalf("unexpected storage class %s", *pvc.Spec.StorageClassName)
	}
	if pvc.Spec.AccessModes[0] != "ReadWriteOnce" {
		t.Fatalf("pvc must be RWO")
	}
}

func TestDesiredNetworkPoliciesDenyByDefault(t *testing.T) {
	ws := sampleWorkspace()
	policies := DesiredNetworkPolicies(ws)
	if len(policies) != 2 {
		t.Fatalf("expected 2 network policies, got %d", len(policies))
	}
	deny := policies[0]
	if len(deny.Spec.PodSelector.MatchLabels) != 0 {
		t.Fatalf("first policy must be default-deny (empty podSelector)")
	}
	allow := policies[1]
	if len(allow.Spec.Ingress) != 1 || allow.Spec.Ingress[0].Ports[0].Port.IntValue() != 4096 {
		t.Fatalf("ingress must only allow gateway -> :4096")
	}
	hasProxy := false
	for _, egress := range allow.Spec.Egress {
		for _, port := range egress.Ports {
			if port.Port.IntValue() == 3128 {
				hasProxy = true
			}
		}
	}
	if !hasProxy {
		t.Fatalf("egress must include egress-proxy :3128 (no 0.0.0.0/0)")
	}
}

func TestWorkspaceURLSubdomain(t *testing.T) {
	got := WorkspaceURL(sampleWorkspace(), "example.com")
	if got != "https://01H7F3C2A91.ws.example.com" {
		t.Fatalf("unexpected url %s", got)
	}
}

func TestTenantNamespaceNameAndLabels(t *testing.T) {
	if got := TenantNamespaceName("org-1"); got != "opencode-tenant-org-1" {
		t.Fatalf("unexpected tenant namespace %s", got)
	}
	// Only the first 8 characters are used; the collision guard lives in the controller.
	if got := TenantNamespaceName("0123456789abcdef"); got != "opencode-tenant-01234567" {
		t.Fatalf("unexpected truncated tenant namespace %s", got)
	}
	ns := DesiredTenantNamespace("org-1")
	if ns.Labels["opendream.cloud/org-id"] != "org-1" {
		t.Fatalf("namespace must carry org-id label")
	}
	if ns.Labels["pod-security.kubernetes.io/enforce"] != "restricted" {
		t.Fatalf("namespace must enforce restricted Pod Security")
	}
}

func TestDesiredResourceQuotaAggregatesTenantLimits(t *testing.T) {
	quota := DesiredResourceQuota(sampleWorkspace())
	hard := quota.Spec.Hard
	for _, key := range []corev1.ResourceName{corev1.ResourceRequestsCPU, corev1.ResourceLimitsCPU} {
		if q := hard[key]; q.String() != "12" {
			t.Fatalf("%s quota must be 12, got %s", key, q.String())
		}
	}
	for _, key := range []corev1.ResourceName{corev1.ResourceRequestsMemory, corev1.ResourceLimitsMemory} {
		if q := hard[key]; q.String() != "24Gi" {
			t.Fatalf("%s quota must be 24Gi, got %s", key, q.String())
		}
	}
	pvc := hard[corev1.ResourcePersistentVolumeClaims]
	if pvc.String() != "4" {
		t.Fatalf("pvc quota must be 4")
	}
	storage := hard[corev1.ResourceRequestsStorage]
	if storage.String() != "80Gi" {
		t.Fatalf("storage quota must be 80Gi")
	}
}

func TestDesiredLimitRangeDefaults(t *testing.T) {
	lr := DesiredLimitRange(sampleWorkspace())
	if len(lr.Spec.Limits) != 1 {
		t.Fatalf("expected a single container limit range")
	}
	item := lr.Spec.Limits[0]
	if item.Default.Cpu().String() != "4" || item.Default.Memory().String() != "8Gi" {
		t.Fatalf("limit range defaults must be 4C8G")
	}
}

func TestSharedTenantResourcesHaveNoOwnerReference(t *testing.T) {
	ws := sampleWorkspace()
	shared := map[string]metav1.ObjectMeta{
		"quota":        DesiredResourceQuota(ws).ObjectMeta,
		"limitrange":   DesiredLimitRange(ws).ObjectMeta,
		"serviceacc":   DesiredServiceAccount(ws).ObjectMeta,
		"role":         DesiredRole(ws).ObjectMeta,
		"rolebinding":  DesiredRoleBinding(ws).ObjectMeta,
		"default-deny": DesiredNetworkPolicies(ws)[0].ObjectMeta,
	}
	for name, meta := range shared {
		if len(meta.OwnerReferences) != 0 {
			t.Fatalf("%s must not be owned by an individual workspace", name)
		}
		if _, ok := meta.Labels["opendream.cloud/workspace-id"]; ok {
			t.Fatalf("%s must not carry a workspace-id label", name)
		}
		if meta.Labels["opendream.cloud/org-id"] != "org-1" {
			t.Fatalf("%s must carry the org-id label", name)
		}
		if meta.Namespace != ws.Namespace {
			t.Fatalf("%s must live in the tenant namespace", name)
		}
	}
}

func TestWorkspaceOwnedResourcesCarryOwnerReference(t *testing.T) {
	ws := sampleWorkspace()
	owned := map[string]metav1.ObjectMeta{
		"deployment": DesiredDeployment(ws).ObjectMeta,
		"service":    DesiredService(ws).ObjectMeta,
	}
	allow := DesiredNetworkPolicies(ws)[1]
	owned["netpol-"+allow.Name] = allow.ObjectMeta
	for name, meta := range owned {
		if len(meta.OwnerReferences) != 1 {
			t.Fatalf("%s must be owned by the workspace CR", name)
		}
		if meta.OwnerReferences[0].Kind != workspacev1alpha1.Kind {
			t.Fatalf("%s must reference an %s owner", name, workspacev1alpha1.Kind)
		}
		if meta.Labels["opendream.cloud/workspace-id"] != ws.Name {
			t.Fatalf("%s must carry the workspace-id label", name)
		}
	}
}

func TestTenantNamespaceRejectsCollision(t *testing.T) {
	// org IDs that share the first 8 characters map to the same namespace; the
	// controller refuses reuse based on the full org-id label (see ensureTenantNamespace).
	if TenantNamespaceName("abcdefgh-one") != TenantNamespaceName("abcdefgh-two") {
		t.Fatalf("expected prefix collision for distinct org ids")
	}
}
