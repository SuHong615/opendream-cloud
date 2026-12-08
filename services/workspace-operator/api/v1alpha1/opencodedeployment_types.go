package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

const (
	// OpenCodeDeploymentKind is the M4b2b managed application workload resource.
	OpenCodeDeploymentKind = "OpenCodeDeployment"
	// OpenCodeDeploymentFinalizer protects retained PVCs during CR deletion.
	OpenCodeDeploymentFinalizer = "workspace.opencode.cloud/deployment-finalizer"
)

// OpenCodeDeploymentRuntime is the execution contract derived from an active
// runtime profile by the control plane.
type OpenCodeDeploymentRuntime struct {
	Image         string `json:"image"`
	CPU           string `json:"cpu"`
	Memory        string `json:"memory"`
	EnvFromSecret string `json:"envFromSecret,omitempty"`
	Port          int32  `json:"port"`
	// StorageSize is optional; dedicated deployments default to 10Gi.
	StorageSize string `json:"storageSize,omitempty"`
}

// OpenCodeDeploymentRetention controls how long a dedicated PVC is retained
// after the deployment CR is deleted. Zero means delete immediately.
type OpenCodeDeploymentRetention struct {
	PVCRetainDays int32 `json:"pvcRetainDays,omitempty"`
}

// OpenCodeDeploymentSpec is the desired state written by the control plane.
type OpenCodeDeploymentSpec struct {
	OrgID           string                      `json:"orgId"`
	TeamID          string                      `json:"teamId"`
	DeploymentID    string                      `json:"deploymentId"`
	ReleaseID       string                      `json:"releaseId"`
	Mode            string                      `json:"mode"`
	Runtime         OpenCodeDeploymentRuntime   `json:"runtime"`
	RetentionPolicy OpenCodeDeploymentRetention `json:"retentionPolicy,omitempty"`
	NetpolProfile   string                      `json:"netpolProfile"`
	DesiredState    string                      `json:"desiredState,omitempty"`
}

// OpenCodeDeploymentStatus is written only by the operator.
type OpenCodeDeploymentStatus struct {
	Phase              string      `json:"phase,omitempty"`
	Reason             string      `json:"reason,omitempty"`
	ObservedGeneration int64       `json:"observedGeneration,omitempty"`
	AccessService      string      `json:"accessService,omitempty"`
	AccessPath         string      `json:"accessPath,omitempty"`
	PVCName            string      `json:"pvcName,omitempty"`
	Conditions         []Condition `json:"conditions,omitempty"`
}

// OpenCodeDeployment is a namespace-scoped application deployment.
type OpenCodeDeployment struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	Spec              OpenCodeDeploymentSpec   `json:"spec,omitempty"`
	Status            OpenCodeDeploymentStatus `json:"status,omitempty"`
}

// OpenCodeDeploymentList is the list type.
type OpenCodeDeploymentList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []OpenCodeDeployment `json:"items"`
}

func (in *OpenCodeDeployment) DeepCopyInto(out *OpenCodeDeployment) {
	*out = *in
	out.TypeMeta = in.TypeMeta
	in.ObjectMeta.DeepCopyInto(&out.ObjectMeta)
	if in.Status.Conditions != nil {
		out.Status.Conditions = make([]Condition, len(in.Status.Conditions))
		copy(out.Status.Conditions, in.Status.Conditions)
	}
}

func (in *OpenCodeDeployment) DeepCopy() *OpenCodeDeployment {
	if in == nil {
		return nil
	}
	out := new(OpenCodeDeployment)
	in.DeepCopyInto(out)
	return out
}

func (in *OpenCodeDeployment) DeepCopyObject() runtime.Object {
	if c := in.DeepCopy(); c != nil {
		return c
	}
	return nil
}

func (in *OpenCodeDeploymentList) DeepCopyInto(out *OpenCodeDeploymentList) {
	*out = *in
	out.TypeMeta = in.TypeMeta
	in.ListMeta.DeepCopyInto(&out.ListMeta)
	if in.Items != nil {
		out.Items = make([]OpenCodeDeployment, len(in.Items))
		for i := range in.Items {
			in.Items[i].DeepCopyInto(&out.Items[i])
		}
	}
}

func (in *OpenCodeDeploymentList) DeepCopy() *OpenCodeDeploymentList {
	if in == nil {
		return nil
	}
	out := new(OpenCodeDeploymentList)
	in.DeepCopyInto(out)
	return out
}

func (in *OpenCodeDeploymentList) DeepCopyObject() runtime.Object {
	if c := in.DeepCopy(); c != nil {
		return c
	}
	return nil
}
