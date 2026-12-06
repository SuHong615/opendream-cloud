{{- define "opendream-cloud.name" -}}
opendream-cloud
{{- end -}}

{{- define "opendream-cloud.labels" -}}
app.kubernetes.io/name: {{ include "opendream-cloud.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{- define "opendream-cloud.image" -}}
{{- $img := . -}}
{{- if $img.digest -}}
{{ printf "%s@%s" $img.repository $img.digest }}
{{- else -}}
{{ printf "%s:%s" $img.repository $img.tag }}
{{- end -}}
{{- end -}}

{{- define "opendream-cloud.workspaceDomain" -}}
{{- if .Values.operator.workspaceDomain -}}
{{ .Values.operator.workspaceDomain }}
{{- else -}}
{{ .Values.global.domain }}
{{- end -}}
{{- end -}}

{{- define "opendream-cloud.nodeEnv" -}}
{{- $environment := .Values.global.environment | default "development" -}}
{{- if eq $environment "dev" -}}
development
{{- else if eq $environment "prod" -}}
production
{{- else -}}
{{ $environment }}
{{- end -}}
{{- end -}}

{{- define "opendream-cloud.validateAuthOverlay" -}}
{{- $environment := .Values.global.environment | default "development" -}}
{{- $allowDevLogin := .Values.controlPlane.env.ALLOW_DEV_LOGIN | default "0" | toString -}}
{{- $oidcMock := .Values.controlPlane.env.OIDC_MOCK | default "0" | toString -}}
{{- if and (ne $environment "dev") (or (eq $allowDevLogin "1") (eq $oidcMock "1")) -}}
{{- fail "ALLOW_DEV_LOGIN and OIDC_MOCK may only be enabled by values-dev.yaml with global.environment=dev" -}}
{{- end -}}
{{- end -}}
