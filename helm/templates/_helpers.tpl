{{/* The name every object of the release carries. */}}
{{- define "market-data.resourceName" -}}
{{- trimSuffix "-" (trunc 63 .Release.Name) -}}
{{- end -}}

{{/* Labels that the Deployment and Service select Pods by. Selectors are immutable: do not change these after the first install. */}}
{{- define "market-data.selectorLabels" -}}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/name: {{ .Chart.Name }}
{{- end -}}

{{/* Labels for the metadata of every object. */}}
{{- define "market-data.labels" -}}
{{ include "market-data.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/version: {{ trimSuffix "-" (trunc 63 .Values.image.tag) | quote }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{/* Container hardening shared by the service and the test Pod. */}}
{{- define "market-data.containerSecurityContext" -}}
capabilities:
  drop:
    - ALL
readOnlyRootFilesystem: true
allowPrivilegeEscalation: false
{{- end -}}

{{/* One HTTP probe on the named container port. Takes a dict with the probe settings under "probe". */}}
{{- define "market-data.httpProbe" -}}
httpGet:
  port: http
  path: {{ .probe.path }}
failureThreshold: {{ .probe.failureThreshold }}
periodSeconds: {{ .probe.periodSeconds }}
timeoutSeconds: {{ .probe.timeoutSeconds }}
{{- end -}}
