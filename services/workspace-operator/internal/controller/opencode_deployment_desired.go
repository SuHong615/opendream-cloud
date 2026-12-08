package controller

import (
	"os"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"

	workspacev1alpha1 "github.com/opendream-cloud/workspace-operator/api/v1alpha1"
)

const (
	OpenCodeDeploymentPrefix    = "app-"
	OpenCodeDeploymentDataPath  = "/data"
	OpenCodeDeploymentTmpPath   = "/tmp"
	OpenCodeDeploymentVarTmp    = "/var/tmp"
	OpenCodeDeploymentAccessKey = "opendream.cloud/access-path"
)

// LabelsForOpenCodeDeployment are the mandatory cross-resource ownership and
// tenant labels consumed by gateway authorization and NetworkPolicy selectors.
func LabelsForOpenCodeDeployment(deployment *workspacev1alpha1.OpenCodeDeployment) map[string]string {
	labels := map[string]string{
		"app.kubernetes.io/name":        "opencode-deployment",
		"app.kubernetes.io/managed-by":  "workspace-operator",
		"app.kubernetes.io/component":   deployment.Spec.Mode,
		"opendream.cloud/managed-by":    "workspace-operator",
		"opendream.cloud/deployment-id": deployment.Spec.DeploymentID,
	}
	if deployment.Spec.OrgID != "" {
		labels["opendream.cloud/org-id"] = deployment.Spec.OrgID
	}
	if deployment.Spec.TeamID != "" {
		labels["opendream.cloud/team-id"] = deployment.Spec.TeamID
	}
	return labels
}

func OpenCodeDeploymentServiceName(deployment *workspacev1alpha1.OpenCodeDeployment) string {
	return boundedName(deployment.Name, "-svc", 63)
}

func OpenCodeDeploymentPVCName(deployment *workspacev1alpha1.OpenCodeDeployment) string {
	return boundedName(deployment.Name, "-data", 63)
}

func OpenCodeDeploymentNetpolName(deployment *workspacev1alpha1.OpenCodeDeployment) string {
	return boundedName(deployment.Name, "-allow", 63)
}

func OpenCodeDeploymentPodName(deployment *workspacev1alpha1.OpenCodeDeployment) string {
	return boundedName(deployment.Name, "-runtime", 63)
}

func boundedName(base, suffix string, max int) string {
	if len(base)+len(suffix) <= max {
		return base + suffix
	}
	trimmed := strings.TrimRight(base[:max-len(suffix)], "-")
	if trimmed == "" {
		trimmed = "deployment"
	}
	return trimmed + suffix
}

func OpenCodeDeploymentAccess(deployment *workspacev1alpha1.OpenCodeDeployment) (string, string) {
	if deployment.Spec.Mode == "shared" {
		return "http://app-gateway.opencode-gateway.svc.cluster.local:8080",
			"/shared-runtime/" + deployment.Spec.DeploymentID + "/"
	}
	service := OpenCodeDeploymentServiceName(deployment)
	return "http://" + service + "." + deployment.Namespace + ".svc.cluster.local", "/"
}

func deploymentOwnerReference(deployment *workspacev1alpha1.OpenCodeDeployment) metav1.OwnerReference {
	return *metav1.NewControllerRef(deployment, workspacev1alpha1.SchemeGroupVersion.WithKind(workspacev1alpha1.OpenCodeDeploymentKind))
}

func deploymentObjectMeta(deployment *workspacev1alpha1.OpenCodeDeployment, name string) metav1.ObjectMeta {
	return metav1.ObjectMeta{
		Name:            name,
		Namespace:       deployment.Namespace,
		Labels:          LabelsForOpenCodeDeployment(deployment),
		OwnerReferences: []metav1.OwnerReference{deploymentOwnerReference(deployment)},
	}
}

func deploymentStorageSize(deployment *workspacev1alpha1.OpenCodeDeployment) string {
	if strings.TrimSpace(deployment.Spec.Runtime.StorageSize) != "" {
		return deployment.Spec.Runtime.StorageSize
	}
	return "10Gi"
}

func deploymentStorageClass() string {
	if value := strings.TrimSpace(os.Getenv("DEPLOYMENT_STORAGE_CLASS")); value != "" {
		return value
	}
	return "opencode-essd"
}

// DesiredOpenCodeDeploymentPVC is only for dedicated mode. It intentionally
// has no ownerReference so Kubernetes garbage collection cannot bypass the
// retentionPolicy finalizer.
func DesiredOpenCodeDeploymentPVC(deployment *workspacev1alpha1.OpenCodeDeployment) *corev1.PersistentVolumeClaim {
	if deployment.Spec.Mode != "dedicated" {
		return nil
	}
	storageClass := deploymentStorageClass()
	return &corev1.PersistentVolumeClaim{
		ObjectMeta: metav1.ObjectMeta{
			Name:      OpenCodeDeploymentPVCName(deployment),
			Namespace: deployment.Namespace,
			Labels:    LabelsForOpenCodeDeployment(deployment),
			Annotations: map[string]string{
				"opendream.cloud/retain": "true",
			},
		},
		Spec: corev1.PersistentVolumeClaimSpec{
			AccessModes:      []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
			StorageClassName: &storageClass,
			Resources: corev1.VolumeResourceRequirements{
				Requests: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse(deploymentStorageSize(deployment))},
			},
		},
	}
}

func deploymentPodSpec(deployment *workspacev1alpha1.OpenCodeDeployment) corev1.PodSpec {
	runAsUser := int64(1000)
	runAsGroup := int64(1000)
	fsGroup := int64(1000)
	automount := false
	readOnlyRoot := true
	privileged := false
	allowEscalation := false
	port := deployment.Spec.Runtime.Port
	if port <= 0 {
		port = 3000
	}

	container := corev1.Container{
		Name:            "runtime",
		Image:           deployment.Spec.Runtime.Image,
		ImagePullPolicy: corev1.PullIfNotPresent,
		Ports:           []corev1.ContainerPort{{Name: "http", ContainerPort: port, Protocol: corev1.ProtocolTCP}},
		Resources: corev1.ResourceRequirements{
			Requests: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse(deployment.Spec.Runtime.CPU),
				corev1.ResourceMemory: resource.MustParse(deployment.Spec.Runtime.Memory),
			},
			Limits: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse(deployment.Spec.Runtime.CPU),
				corev1.ResourceMemory: resource.MustParse(deployment.Spec.Runtime.Memory),
			},
		},
		SecurityContext: &corev1.SecurityContext{
			RunAsNonRoot:             boolPtr(true),
			RunAsUser:                &runAsUser,
			RunAsGroup:               &runAsGroup,
			AllowPrivilegeEscalation: &allowEscalation,
			Privileged:               &privileged,
			ReadOnlyRootFilesystem:   &readOnlyRoot,
			Capabilities:             &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}},
			SeccompProfile:           &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
		},
		VolumeMounts: []corev1.VolumeMount{
			{Name: "tmp", MountPath: OpenCodeDeploymentTmpPath},
			{Name: "var-tmp", MountPath: OpenCodeDeploymentVarTmp},
		},
	}
	if secret := strings.TrimSpace(deployment.Spec.Runtime.EnvFromSecret); secret != "" {
		container.EnvFrom = []corev1.EnvFromSource{{SecretRef: &corev1.SecretEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: secret}}}}
	}

	volumes := []corev1.Volume{
		{Name: "tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: quantityPtr("1Gi")}}},
		{Name: "var-tmp", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{SizeLimit: quantityPtr("1Gi")}}},
	}
	if deployment.Spec.Mode == "dedicated" {
		container.VolumeMounts = append(container.VolumeMounts, corev1.VolumeMount{Name: "data", MountPath: OpenCodeDeploymentDataPath})
		volumes = append(volumes, corev1.Volume{Name: "data", VolumeSource: corev1.VolumeSource{
			PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: OpenCodeDeploymentPVCName(deployment)},
		}})
	}

	return corev1.PodSpec{
		HostNetwork:                   false,
		HostPID:                       false,
		HostIPC:                       false,
		ServiceAccountName:            RuntimeServiceAccountName,
		AutomountServiceAccountToken:  &automount,
		TerminationGracePeriodSeconds: int64Ptr(30),
		SecurityContext: &corev1.PodSecurityContext{
			RunAsNonRoot:   boolPtr(true),
			RunAsUser:      &runAsUser,
			RunAsGroup:     &runAsGroup,
			FSGroup:        &fsGroup,
			SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault},
		},
		Containers: []corev1.Container{container},
		Volumes:    volumes,
	}
}

func DesiredOpenCodeDeploymentWorkload(deployment *workspacev1alpha1.OpenCodeDeployment) *appsv1.Deployment {
	if deployment.Spec.Mode != "dedicated" {
		return nil
	}
	replicas := int32(1)
	labels := LabelsForOpenCodeDeployment(deployment)
	return &appsv1.Deployment{
		ObjectMeta: deploymentObjectMeta(deployment, deployment.Name),
		Spec: appsv1.DeploymentSpec{
			Replicas: &replicas,
			Strategy: appsv1.DeploymentStrategy{Type: appsv1.RecreateDeploymentStrategyType},
			Selector: &metav1.LabelSelector{MatchLabels: map[string]string{"opendream.cloud/deployment-id": deployment.Spec.DeploymentID}},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: labels},
				Spec:       deploymentPodSpec(deployment),
			},
		},
	}
}

// DesiredOpenCodeDeploymentPod gives shared mode a deliberately minimal,
// stateless single-container runtime with no PVC or persistent volume.
func DesiredOpenCodeDeploymentPod(deployment *workspacev1alpha1.OpenCodeDeployment) *corev1.Pod {
	if deployment.Spec.Mode != "shared" {
		return nil
	}
	return &corev1.Pod{
		ObjectMeta: deploymentObjectMeta(deployment, OpenCodeDeploymentPodName(deployment)),
		Spec:       deploymentPodSpec(deployment),
	}
}

func DesiredOpenCodeDeploymentService(deployment *workspacev1alpha1.OpenCodeDeployment) *corev1.Service {
	port := deployment.Spec.Runtime.Port
	if port <= 0 {
		port = 3000
	}
	return &corev1.Service{
		ObjectMeta: deploymentObjectMeta(deployment, OpenCodeDeploymentServiceName(deployment)),
		Spec: corev1.ServiceSpec{
			Type:     corev1.ServiceTypeClusterIP,
			Selector: map[string]string{"opendream.cloud/deployment-id": deployment.Spec.DeploymentID},
			Ports: []corev1.ServicePort{{
				Name:       "http",
				Protocol:   corev1.ProtocolTCP,
				Port:       80,
				TargetPort: intstr.FromInt32(port),
			}},
		},
	}
}

func DesiredOpenCodeDeploymentNetworkPolicy(deployment *workspacev1alpha1.OpenCodeDeployment) *networkingv1.NetworkPolicy {
	port := deployment.Spec.Runtime.Port
	if port <= 0 {
		port = 3000
	}
	tcp := corev1.ProtocolTCP
	udp := corev1.ProtocolUDP
	port53 := intstr.FromInt32(53)
	appPort := intstr.FromInt32(port)
	gatewayName := "app-gateway"
	if deployment.Spec.NetpolProfile == "dedicated-default" {
		gatewayName = "workspace-gateway"
	}
	return &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{
			Name:            OpenCodeDeploymentNetpolName(deployment),
			Namespace:       deployment.Namespace,
			Labels:          LabelsForOpenCodeDeployment(deployment),
			OwnerReferences: []metav1.OwnerReference{deploymentOwnerReference(deployment)},
			Annotations:     map[string]string{"opendream.cloud/netpol-profile": deployment.Spec.NetpolProfile},
		},
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{MatchLabels: map[string]string{"opendream.cloud/deployment-id": deployment.Spec.DeploymentID}},
			PolicyTypes: []networkingv1.PolicyType{networkingv1.PolicyTypeIngress, networkingv1.PolicyTypeEgress},
			Ingress: []networkingv1.NetworkPolicyIngressRule{{
				From: []networkingv1.NetworkPolicyPeer{{
					NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": GatewayNamespace}},
					PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"app.kubernetes.io/name": gatewayName}},
				}},
				Ports: []networkingv1.NetworkPolicyPort{{Protocol: &tcp, Port: &appPort}},
			}},
			Egress: []networkingv1.NetworkPolicyEgressRule{
				{
					To: []networkingv1.NetworkPolicyPeer{{
						NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}},
						PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"k8s-app": "kube-dns"}},
					}},
					Ports: []networkingv1.NetworkPolicyPort{{Protocol: &udp, Port: &port53}, {Protocol: &tcp, Port: &port53}},
				},
			},
		},
	}
}
