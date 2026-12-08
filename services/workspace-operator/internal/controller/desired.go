// Package controller 瀹炵幇 OpencodeWorkspace 鐨?reconcile锛氭妸 CR 鏀舵暃涓?
// Deployment(4C8G) + PVC(Retain) + Service + NetworkPolicy锛屽苟绠＄悊绉熸埛绾ч殧绂昏祫婧愩€?
package controller

import (
	"fmt"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

const (
	// OpencodePort 鏄?opencode serve 鍥哄畾绔彛锛堜笉鍙紓绉伙細蹇呴』鏄惧紡 --port 4096锛夈€?
	OpencodePort int32 = 4096
	// AgentHealthPort 鏄?workspace-agent 鍋ュ悍/鎺㈤拡绔彛銆?
	AgentHealthPort int32 = 8081

	workspaceCPU      = "4"
	workspaceMemory   = "8Gi"
	ephemeralStorage  = "2Gi"
	defaultPVCSize    = "20Gi"
	defaultStorageCls = "alicloud-disk-essd"
	passwordSecretKey = "OPENCODE_SERVER_PASSWORD"

	// GatewayNamespace 鏄墍鏈夊伐浣滃尯娴侀噺鐨勫敮涓€鍏ュ彛鍛藉悕绌洪棿銆?
	GatewayNamespace = "opencode-gateway"
	// ControlPlaneNamespace 鎵胯浇 control-plane銆?
	ControlPlaneNamespace = "opencode-control"
	// PlatformNamespace 鎵胯浇 memory/mcp 绛夊钩鍙版湇鍔°€?
	PlatformNamespace = "platform-system"
	// EgressProxyPort 鏄伐浣滃尯鍞竴鍏綉鍑哄彛锛堢櫧鍚嶅崟浠ｇ悊锛夈€?
	EgressProxyPort int32 = 3128
	// LiteLLMPort 鏄ā鍨嬬綉鍏崇鍙ｃ€?
	LiteLLMPort int32 = 4000

	// TenantNamespacePrefix 鏄瘡涓粍缁囩嫭绔嬭繍琛屾椂鐨勫懡鍚嶇┖闂村墠缂€銆?
	TenantNamespacePrefix = "opencode-tenant-"
	// RuntimeServiceAccountName 鏄伐浣滃尯 Pod 浣跨敤鐨勯浂鏉冮檺 ServiceAccount銆?
	RuntimeServiceAccountName = "workspace-runtime"
)

// TenantNamespaceName 杩斿洖绋冲畾涓?DNS-1123 鍚堟硶鐨勭鎴峰懡鍚嶇┖闂村悕銆?
// 鍙娇鐢?orgId 鍓?8 涓瓧绗︼紱鍥犳 controller 蹇呴』鏍￠獙瀹屾暣 org-id label锛岄伩鍏嶅墠缂€纰版挒瀵艰嚧澶嶇敤銆?
func TenantNamespaceName(orgID string) string {
	s := strings.ToLower(strings.TrimSpace(orgID))
	if s == "" {
		s = "unknown"
	}
	s = strings.Trim(s, "-")
	if len(s) > 8 {
		s = s[:8]
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	name := strings.Trim(b.String(), "-")
	if name == "" {
		name = "unknown"
	}
	return TenantNamespacePrefix + name
}

// LabelsForWorkspace 杩斿洖鏍囧噯鏍囩锛堢鎴?宸ヤ綔鍖哄彲瑙傛祴涓庢垚鏈綊闆嗕緷璧栧畠浠級銆?
func LabelsForWorkspace(ws *workspacev1alpha1.OpencodeWorkspace) map[string]string {
	labels := map[string]string{
		"app.kubernetes.io/name":       "opencode-workspace",
		"app.kubernetes.io/managed-by": "workspace-operator",
		"opencode.cloud/workspace-id":  ws.Name,
		"opendream.cloud/workspace-id": ws.Name,
		"opendream.cloud/managed-by":   "workspace-operator",
	}
	if ws.Spec.Owner.OrgID != "" {
		labels["opencode.cloud/org-id"] = ws.Spec.Owner.OrgID
		labels["opendream.cloud/org-id"] = ws.Spec.Owner.OrgID
	}
	if ws.Spec.Owner.UserID != "" {
		labels["opencode.cloud/owner-user-id"] = ws.Spec.Owner.UserID
		labels["opendream.cloud/owner-user-id"] = ws.Spec.Owner.UserID
	}
	return labels
}

// DesiredTenantNamespace 杩斿洖绉熸埛闅旂鍛藉悕绌洪棿銆侼amespace 鏄?cluster-scoped锛?
// 鏃犳硶 owner-reference 鍒?namespaced CR锛屽洜姝や娇鐢ㄥ畬鏁?org-id label 浣滀负褰掑睘閿€?
func DesiredTenantNamespace(orgID string) *corev1.Namespace {
	name := TenantNamespaceName(orgID)
	labels := map[string]string{
		"app.kubernetes.io/managed-by":               "workspace-operator",
		"app.kubernetes.io/name":                     "opencode-tenant",
		"opendream.cloud/org-id":                     orgID,
		"opencode.cloud/org-id":                      orgID,
		"pod-security.kubernetes.io/enforce":         "restricted",
		"pod-security.kubernetes.io/enforce-version": "latest",
		"pod-security.kubernetes.io/audit":           "restricted",
		"pod-security.kubernetes.io/audit-version":   "latest",
		"pod-security.kubernetes.io/warn":            "restricted",
		"pod-security.kubernetes.io/warn-version":    "latest",
	}
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: labels}}
}

// DesiredResourceQuota 杩斿洖绉熸埛绾х‖閰嶉銆?
// TODO(P0-M4b2): 浠?TeamQuota/entitlement 鑱氬悎鍊肩敓鎴愶紱M4b1 鍏堜娇鐢ㄧ敓浜у畨鍏ㄩ粯璁ゅ€笺€?
func DesiredResourceQuota(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.ResourceQuota {
	return &corev1.ResourceQuota{
		ObjectMeta: tenantSharedObjectMeta(ws, "tenant-quota", "tenant-quota"),
		Spec: corev1.ResourceQuotaSpec{Hard: corev1.ResourceList{
			corev1.ResourceRequestsCPU:            resource.MustParse("12"),
			corev1.ResourceLimitsCPU:              resource.MustParse("12"),
			corev1.ResourceRequestsMemory:         resource.MustParse("24Gi"),
			corev1.ResourceLimitsMemory:           resource.MustParse("24Gi"),
			corev1.ResourcePersistentVolumeClaims: resource.MustParse("4"),
			corev1.ResourceRequestsStorage:        resource.MustParse("80Gi"),
			corev1.ResourceName("count/opencodeworkspaces.workspace.opencode.cloud"):  resource.MustParse("4"),
			corev1.ResourceName("count/opencodedeployments.workspace.opencode.cloud"): resource.MustParse("20"),
		}},
	}
}

// DesiredLimitRange 闄愬埗姣忎釜瀹瑰櫒鍙兘鐢宠/鑾峰緱 4C8G銆?
func DesiredLimitRange(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.LimitRange {
	defaults := corev1.ResourceList{
		corev1.ResourceCPU:    resource.MustParse(workspaceCPU),
		corev1.ResourceMemory: resource.MustParse(workspaceMemory),
	}
	return &corev1.LimitRange{
		ObjectMeta: tenantSharedObjectMeta(ws, "workspace-limits", "tenant-limit-range"),
		Spec: corev1.LimitRangeSpec{Limits: []corev1.LimitRangeItem{{
			Type:    corev1.LimitTypeContainer,
			Default: defaults, DefaultRequest: defaults.DeepCopy(), Max: defaults.DeepCopy(),
		}}},
	}
}

// DesiredServiceAccount 杩斿洖宸ヤ綔鍖鸿繍琛屾椂 SA銆倀oken 鐢?Pod automount=false 鍏抽棴銆?
func DesiredServiceAccount(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.ServiceAccount {
	return &corev1.ServiceAccount{
		ObjectMeta:                   tenantSharedObjectMeta(ws, RuntimeServiceAccountName, "tenant-runtime-sa"),
		AutomountServiceAccountToken: boolPtr(false),
	}
}

// DesiredRole 鏄浂鏉冮檺 Role锛涘伐浣滃尯杩愯鏃朵笉闇€瑕?Kubernetes API 鏉冮檺銆?
func DesiredRole(ws *workspacev1alpha1.OpencodeWorkspace) *rbacv1.Role {
	return &rbacv1.Role{
		ObjectMeta: tenantSharedObjectMeta(ws, RuntimeServiceAccountName, "tenant-runtime-role"),
		Rules:      []rbacv1.PolicyRule{},
	}
}

// DesiredRoleBinding 灏嗛浂鏉冮檺 Role 缁戝畾鍒?runtime SA銆?
func DesiredRoleBinding(ws *workspacev1alpha1.OpencodeWorkspace) *rbacv1.RoleBinding {
	return &rbacv1.RoleBinding{
		ObjectMeta: tenantSharedObjectMeta(ws, RuntimeServiceAccountName, "tenant-runtime-rolebinding"),
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: RuntimeServiceAccountName},
		Subjects: []rbacv1.Subject{{
			Kind:      rbacv1.ServiceAccountKind,
			Name:      RuntimeServiceAccountName,
			Namespace: ws.Namespace,
		}},
	}
}

// tenantSharedObjectMeta builds metadata for tenant-scoped resources that are
// shared by every workspace in an organization (quota, limit range, RBAC).
// These resources must NOT carry a workspace owner reference, or deleting a
// single workspace would cascade-delete resources used by its siblings.
// Tenant identity is carried only by the org-id label.
func tenantSharedObjectMeta(ws *workspacev1alpha1.OpencodeWorkspace, name, component string) metav1.ObjectMeta {
	labels := map[string]string{
		"app.kubernetes.io/name":       "opencode-workspace",
		"app.kubernetes.io/managed-by": "workspace-operator",
		"app.kubernetes.io/component":  component,
	}
	if ws.Spec.Owner.OrgID != "" {
		labels["opencode.cloud/org-id"] = ws.Spec.Owner.OrgID
		labels["opendream.cloud/org-id"] = ws.Spec.Owner.OrgID
	}
	return metav1.ObjectMeta{
		Name:      name,
		Namespace: ws.Namespace,
		Labels:    labels,
	}
}

// ImageRef 浼樺厛浣跨敤 digest锛堣川閲忕孩绾匡細鐢熶骇绂佹娴姩 tag锛夈€?
func ImageRef(img workspacev1alpha1.Image) string {
	if img.Digest != "" {
		return img.Repository + "@" + img.Digest
	}
	if img.Tag != "" {
		return img.Repository + ":" + img.Tag
	}
	return img.Repository
}

// PVCSize 杩斿洖 PVC 瀹归噺锛堥粯璁?20Gi锛夈€?
func PVCSize(ws *workspacev1alpha1.OpencodeWorkspace) string {
	if ws.Spec.Persistence.Size != "" {
		return ws.Spec.Persistence.Size
	}
	return defaultPVCSize
}

// StorageClass 杩斿洖瀛樺偍绫伙紙榛樿 alicloud-disk-essd锛夈€?
func StorageClass(ws *workspacev1alpha1.OpencodeWorkspace) string {
	if ws.Spec.Persistence.StorageClass != "" {
		return ws.Spec.Persistence.StorageClass
	}
	return defaultStorageCls
}

// PVCName 鏄ǔ瀹氫笖鍙璁＄殑宸ヤ綔鍖烘暟鎹嵎鍚嶃€?
func PVCName(ws *workspacev1alpha1.OpencodeWorkspace) string { return "ws-" + ws.Name }

// DesiredPVC 鏋勯€犲伐浣滃尯 PVC锛歊WO銆丷etain 璇箟锛?*绋虫€佷笅 operator 姘镐笉鑷姩鍒犻櫎 PVC**锛圖1锛夈€?
// 鏁呮剰涓嶈缃?ownerReference锛欳R 鍥炴敹涓嶈兘绾ц仈鍒犻櫎鐢ㄦ埛鏁版嵁锛涢攢姣佸繀椤荤瓑 snapshotConfirmed銆?
func DesiredPVC(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.PersistentVolumeClaim {
	size := resource.MustParse(PVCSize(ws))
	sc := StorageClass(ws)
	labels := LabelsForWorkspace(ws)
	labels["app.kubernetes.io/component"] = "workspace-data"
	return &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      PVCName(ws),
			Namespace: ws.Namespace,
			Labels:    labels,
			Annotations: map[string]string{
				"opencode.cloud/retain": "true",
			},
		},
		Spec: corev1.PersistentVolumeClaimSpec{
			AccessModes:      []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
			StorageClassName: &sc,
			Resources: corev1.VolumeResourceRequirements{
				Requests: corev1.ResourceList{corev1.ResourceStorage: size},
			},
		},
	}
}

// DesiredService 鏋勯€?ClusterIP Service锛堜粎 gateway 鍙闂紝鐢?NetworkPolicy 鏀舵暃锛夈€?
func DesiredService(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.Service {
	return &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ws.Name,
			Namespace: ws.Namespace,
			Labels:    LabelsForWorkspace(ws),
			OwnerReferences: []metav1.OwnerReference{
				*metav1.NewControllerRef(ws, workspacev1alpha1.SchemeGroupVersion.WithKind(workspacev1alpha1.Kind)),
			},
		},
		Spec: corev1.ServiceSpec{
			Type:     corev1.ServiceTypeClusterIP,
			Selector: map[string]string{"opencode.cloud/workspace-id": ws.Name},
			Ports: []corev1.ServicePort{
				{Name: "http", Port: OpencodePort, TargetPort: intstr.FromInt32(OpencodePort), Protocol: corev1.ProtocolTCP},
			},
		},
	}
}

// DesiredDeployment 鏋勯€?4C8G锛坮equests=limits锛夊伐浣滃尯 Deployment銆?
func DesiredDeployment(ws *workspacev1alpha1.OpencodeWorkspace) *appsv1.Deployment {
	replicas := int32(1)
	labels := LabelsForWorkspace(ws)
	runAsUser := int64(1000)
	runAsGroup := int64(1000)
	fsGroup := int64(1000)
	allowEscalation := false
	readOnlyRoot := true
	automount := false

	container := corev1.Container{
		Name:            "workspace",
		Image:           ImageRef(ws.Spec.Image),
		ImagePullPolicy: corev1.PullIfNotPresent,
		Command:         workspaceCommand(ws),
		Args:            workspaceArgs(ws),
		Env: []corev1.EnvVar{
			{Name: "OPENCODE_HOSTNAME", Value: "0.0.0.0"},
			{Name: "OPENCODE_PORT", Value: fmt.Sprintf("%d", OpencodePort)},
			{Name: "OPENCODE_DISABLE_AUTOUPDATE", Value: "1"},
			{Name: "AGENT_HEALTH_PORT", Value: fmt.Sprintf("%d", AgentHealthPort)},
			{Name: "WORKSPACE_ID", Value: ws.Name},
			{Name: "OPENCODE_CONFIG_DIR", Value: "/home/opencode/.config/opencode"},
			{Name: "OPENCODE_DB", Value: "/home/opencode/.local/share/opencode/opencode.db"},
			{
				Name: passwordSecretKey,
				ValueFrom: &corev1.EnvVarSource{
					SecretKeyRef: &corev1.SecretKeySelector{
						LocalObjectReference: corev1.LocalObjectReference{Name: ws.Name + "-auth"},
						Key:                  passwordSecretKey,
					},
				},
			},
		},
		Ports: []corev1.ContainerPort{
			{Name: "http", ContainerPort: OpencodePort, Protocol: corev1.ProtocolTCP},
			{Name: "agent-health", ContainerPort: AgentHealthPort, Protocol: corev1.ProtocolTCP},
		},
		Resources: corev1.ResourceRequirements{
			// 4C8G锛歳equests=limits锛孏uaranteed QoS锛圕1锛涗笉鍏佽瓒呭崠锛夈€?
			Requests: corev1.ResourceList{
				corev1.ResourceCPU:              resource.MustParse(workspaceCPU),
				corev1.ResourceMemory:           resource.MustParse(workspaceMemory),
				corev1.ResourceEphemeralStorage: resource.MustParse(ephemeralStorage),
			},
			Limits: corev1.ResourceList{
				corev1.ResourceCPU:              resource.MustParse(workspaceCPU),
				corev1.ResourceMemory:           resource.MustParse(workspaceMemory),
				corev1.ResourceEphemeralStorage: resource.MustParse(ephemeralStorage),
			},
		},
		SecurityContext: &corev1.SecurityContext{
			AllowPrivilegeEscalation: &allowEscalation,
			ReadOnlyRootFilesystem:   &readOnlyRoot,
			RunAsNonRoot:             boolPtr(true),
			RunAsUser:                &runAsUser,
			RunAsGroup:               &runAsGroup,
			Privileged:               boolPtr(false),
			Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
			SeccompProfile:           &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
		},
		// 鎺㈤拡榛樿璧?agent锛堥伩鍏嶆妸 Basic 瀵嗙爜鍐欒繘鎺㈤拡閰嶇疆锛夛紱runtime.probe=tcp 鏃剁洿鎺ユ帰 4096銆?
		StartupProbe:   startupProbe(ws),
		ReadinessProbe: readinessProbe(ws),
		LivenessProbe:  livenessProbe(ws),
		VolumeMounts: []corev1.VolumeMount{
			{Name: "home", MountPath: "/home/opencode", SubPath: "home"},
			{Name: "home", MountPath: "/workspace", SubPath: "workspace"},
			{Name: "config", MountPath: "/etc/opencode"},
			{Name: "tmp", MountPath: "/tmp"},
			{Name: "vartmp", MountPath: "/var/tmp"},
		},
	}

	return &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ws.Name,
			Namespace: ws.Namespace,
			Labels:    labels,
			OwnerReferences: []metav1.OwnerReference{
				*metav1.NewControllerRef(ws, workspacev1alpha1.SchemeGroupVersion.WithKind(workspacev1alpha1.Kind)),
			},
		},
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			// RWO PVC + SQLite锛氱姝㈠弻 Pod 鍚屾椂鎸傝浇銆?
			Strategy: appsv1.DeploymentStrategy{Type: appsv1.RecreateDeploymentStrategyType},
			Selector: &metav1.LabelSelector{
				MatchLabels: map[string]string{"opencode.cloud/workspace-id": ws.Name},
			},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels},
				Spec: corev1.PodSpec{
					HostNetwork:                   false,
					HostPID:                       false,
					HostIPC:                       false,
					ServiceAccountName:            RuntimeServiceAccountName,
					AutomountServiceAccountToken:  &automount,
					TerminationGracePeriodSeconds: int64Ptr(60),
					SecurityContext: &corev1.PodSecurityContext{
						RunAsNonRoot:   boolPtr(true),
						RunAsUser:      &runAsUser,
						RunAsGroup:     &runAsGroup,
						FSGroup:        &fsGroup,
						SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
					},
					NodeSelector: map[string]string{"dedicated": "workspace"},
					Tolerations: []corev1.Toleration{
						{Key: "dedicated", Operator: corev1.TolerationOpEqual, Value: "workspace", Effect: corev1.TaintEffectNoSchedule},
					},
					Containers: []corev1.Container{container},
					Volumes: []corev1.Volume{
						homeVolume(ws),
						{Name: "config", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: quantityPtr("64Mi")}}},
						{Name: "tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: quantityPtr("2Gi")}}},
						{Name: "vartmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: quantityPtr("1Gi")}}},
					},
				},
			},
		},
	}
}

// DesiredNetworkPolicies 杩斿洖涓ゆ潯鍩虹嚎绛栫暐锛歞efault-deny + 浠呭厑璁?gateway 鍏ョ珯/鐧藉悕鍗曞嚭绔欍€?
func DesiredNetworkPolicies(ws *workspacev1alpha1.OpencodeWorkspace) []*networkingv1.NetworkPolicy {
	labels := LabelsForWorkspace(ws)
	port4096 := intstr.FromInt32(OpencodePort)
	tcp := corev1.ProtocolTCP
	udp := corev1.ProtocolUDP
	port53 := intstr.FromInt32(53)
	port3128 := intstr.FromInt32(EgressProxyPort)
	port4000 := intstr.FromInt32(LiteLLMPort)
	port4107 := intstr.FromInt32(4107)
	port4104 := intstr.FromInt32(4104)

	// Default-deny is shared by the tenant, not owned by one workspace. A per-workspace
	// owner reference would let deleting one workspace remove protection from all its siblings.
	denyAll := &networkingv1.NetworkPolicy{
		ObjectMeta: tenantSharedObjectMeta(ws, "tenant-default-deny", "tenant-network-policy"),
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress},
		},
	}

	allow := &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{
			Name:      ws.Name + "-allow",
			Namespace: ws.Namespace,
			Labels:    labels,
			OwnerReferences: []metav1.OwnerReference{
				*metav1.NewControllerRef(ws, workspacev1alpha1.SchemeGroupVersion.WithKind(workspacev1alpha1.Kind)),
			},
		},
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: map[string]string{"opencode.cloud/workspace-id": ws.Name}},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{
				{
					From: []networkingv1.NetworkPolicyPeer{
						{
							NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": GatewayNamespace}},
							PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": "workspace-gateway"}},
						},
					},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &port4096}},
				},
			},
			Egress: []networkingv1.NetworkPolicyEgressRule{
				{ // DNS
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"k8s-app": "kube-dns"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{
						{Protocol: &udp, Port: &port53},
						{Protocol: &tcp, Port: &port53},
					},
				},
				{ // control-plane
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": ControlPlaneNamespace}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &port4000}},
				},
				{ // memory-service
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": PlatformNamespace}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": "memory-service"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &port4107}},
				},
				{ // mcp-hub
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": PlatformNamespace}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": "mcp-hub"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &port4104}},
				},
				{ // 妯″瀷缃戝叧
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": GatewayNamespace}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": "litellm"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &port4000}},
				},
				{ // 鍞竴鍏綉鍑哄彛锛歟gress-proxy锛堝煙鍚嶇櫧鍚嶅崟 + 瀹¤锛?
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": GatewayNamespace}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": "egress-proxy"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &port3128}},
				},
			},
		},
	}

	return []*networkingv1.NetworkPolicy{denyAll, allow}
}

// WorkspaceURL 璁＄畻宸ヤ綔鍖鸿闂湴鍧€锛堝瓙鍩熷悕锛涗笉鏀寔瀛愯矾寰勶級銆?
func WorkspaceURL(ws *workspacev1alpha1.OpencodeWorkspace, domain string) string {
	return fmt.Sprintf("https://%s.ws.%s", ws.Name, domain)
}

func boolPtr(b bool) *bool    { return &b }
func int64Ptr(i int64) *int64 { return &i }
func quantityPtr(s string) *resource.Quantity {
	q := resource.MustParse(s)
	return &q
}

func workspaceCommand(ws *workspacev1alpha1.OpencodeWorkspace) []string {
	if len(ws.Spec.Runtime.Command) > 0 {
		return ws.Spec.Runtime.Command
	}
	return []string{"/usr/local/bin/opendream-cloud-entrypoint"}
}

func workspaceArgs(ws *workspacev1alpha1.OpencodeWorkspace) []string {
	return ws.Spec.Runtime.Args
}

func agentProbe(path string) *corev1.Probe {
	return &corev1.Probe{
		ProbeHandler: corev1.ProbeHandler{
			HTTPGet: &corev1.HTTPGetAction{Path: path, Port: intstr.FromInt32(AgentHealthPort)},
		},
	}
}

func startupProbe(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.Probe {
	if ws.Spec.Runtime.Probe == "tcp" {
		return &corev1.Probe{
			ProbeHandler:     corev1.ProbeHandler{TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(OpencodePort)}},
			PeriodSeconds:    2,
			FailureThreshold: 90,
			TimeoutSeconds:   2,
		}
	}
	probe := agentProbe("/startupz")
	probe.PeriodSeconds = 2
	probe.FailureThreshold = 45
	probe.TimeoutSeconds = 2
	return probe
}

func readinessProbe(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.Probe {
	if ws.Spec.Runtime.Probe == "tcp" {
		return &corev1.Probe{
			ProbeHandler:     corev1.ProbeHandler{TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(OpencodePort)}},
			PeriodSeconds:    5,
			FailureThreshold: 3,
			TimeoutSeconds:   2,
		}
	}
	probe := agentProbe("/healthz")
	probe.PeriodSeconds = 5
	probe.FailureThreshold = 3
	probe.TimeoutSeconds = 2
	return probe
}

func livenessProbe(ws *workspacev1alpha1.OpencodeWorkspace) *corev1.Probe {
	if ws.Spec.Runtime.Probe == "tcp" {
		return &corev1.Probe{
			ProbeHandler:        corev1.ProbeHandler{TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt32(OpencodePort)}},
			InitialDelaySeconds: 120,
			PeriodSeconds:       20,
			FailureThreshold:    6,
		}
	}
	probe := agentProbe("/livez")
	probe.InitialDelaySeconds = 120
	probe.PeriodSeconds = 20
	probe.FailureThreshold = 6
	return probe
}

func homeVolume(ws *workspacev1alpha1.OpencodeWorkspace) corev1.Volume {
	if ws.Spec.Persistence.Mode == "emptyDir" {
		return corev1.Volume{
			Name: "home",
			VolumeSource: corev1.VolumeSource{
				EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: quantityPtr("2Gi")},
			},
		}
	}
	return corev1.Volume{
		Name: "home",
		VolumeSource: corev1.VolumeSource{
			PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: PVCName(ws)},
		},
	}
}
