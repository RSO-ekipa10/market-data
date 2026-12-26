{{/* The name every object of the release carries. */}}
{{- define "market-data.resourceName" -}}
{{- trimSuffix "-" (trunc 63 .Release.Name) -}}
{{- end -}}

{{/* The ConfigMap with the runtime file, and the directory the Pods mount it as. */}}
{{- define "market-data.runtimeName" -}}
{{- printf "%s-runtime" (trimSuffix "-" (trunc 55 .Release.Name)) -}}
{{- end -}}

{{- define "market-data.runtimeDir" -}}
/etc/market-data/runtime
{{- end -}}

{{/* Labels that the Deployment and Service select Pods by. Selectors are immutable: do not change these after the first install. */}}
{{- define "market-data.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Labels for the metadata of every object. Their text is part of checksum/config, so a reorder restarts the Pods. */}}
{{- define "market-data.labels" -}}
{{ include "market-data.selectorLabels" . }}
app.kubernetes.io/version: {{ trimSuffix "-" (trunc 63 .Values.image.tag) | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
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

{{/* Pod-level hardening; takes a dict with "uid", the numeric user and group the Pod runs as. */}}
{{- define "market-data.podSecurityContext" -}}
seccompProfile: {type: RuntimeDefault}
runAsNonRoot: true
runAsUser: {{ .uid }}
runAsGroup: {{ .uid }}
{{- end -}}

{{/* The three kubelet probes, each built by market-data.httpProbe from the matching entry of .Values.probes. */}}
{{- define "market-data.probes" -}}
{{- $root := . -}}
{{- range $setting, $field := dict "liveness" "livenessProbe" "readiness" "readinessProbe" "startup" "startupProbe" }}
{{ $field }}:
  {{- include "market-data.httpProbe" (dict "probe" (get $root.Values.probes $setting)) | nindent 2 }}
{{- end }}
{{- end -}}

{{/* What the service container runs with: port, environment from the ConfigMap, the Secret as files, probes, limits, hardening, scratch space. */}}
{{- define "market-data.containerRuntime" -}}
ports:
  - {name: http, containerPort: {{ .Values.service.port }}, protocol: TCP}
  - {name: metrics, containerPort: {{ .Values.metrics.port }}, protocol: TCP}
envFrom:
  - configMapRef: {name: {{ include "market-data.resourceName" . }}}
env:
  - {name: SECRETS_DIR, value: /run/secrets/app}
{{- include "market-data.probes" . }}
resources:
  {{- toYaml .Values.resources | nindent 2 }}
securityContext:
  {{- include "market-data.containerSecurityContext" . | nindent 2 }}
volumeMounts:
  - {name: tmp, mountPath: /tmp}
  - {name: app-secrets, mountPath: /run/secrets/app, readOnly: true}
  # The directory and not a subPath, which would never show an update.
  - {name: runtime, mountPath: {{ include "market-data.runtimeDir" . }}, readOnly: true}
{{- end -}}

{{/* Pod template annotations: the checksum of the ConfigMap, where Prometheus scrapes, then whatever the values add. */}}
{{- define "market-data.podAnnotations" -}}
checksum/config: {{ include (print $.Template.BasePath "/configmap.yaml") . | sha256sum }}
prometheus.io/scrape: "true"
prometheus.io/port: {{ quote .Values.metrics.port }}
prometheus.io/path: /metrics
{{- with .Values.podAnnotations }}
{{ toYaml . }}
{{- end }}
{{- end -}}
