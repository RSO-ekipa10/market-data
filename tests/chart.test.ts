import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Neither helm lint nor kubeconform notices when the digest handling disappears, so it is pinned here.

const fileText = (relative: string): string => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

describe("chart image reference", () => {
  it("is pulled by digest when image.digest is set and by tag when it is empty", () => {
    const deployment = fileText("helm/templates/deployment.yaml");
    expect(deployment).toContain('{{ .Values.image.repository }}:{{ .Values.image.tag }}{{ with .Values.image.digest }}@{{ . }}{{ end }}');
    expect(fileText("helm/values.yaml")).toMatch(/^ {2}digest: ""$/m);
  });

  it("only allows an empty digest or sha256: followed by 64 lowercase hex digits", () => {
    type Schema = { properties: { image: { properties: { digest: { pattern: string } } } } };
    const { pattern } = (JSON.parse(fileText("helm/values.schema.json")) as Schema).properties.image.properties.digest;
    const allowed = new RegExp(pattern);

    expect(["", `sha256:${"0f".repeat(32)}`].map((digest) => allowed.test(digest))).toEqual([true, true]);
    const refused = ["latest", "sha256:abc", `sha256:${"A".repeat(64)}`, `sha256:${"a".repeat(65)}`];
    expect(refused.map((digest) => allowed.test(digest))).toEqual([false, false, false, false]);
  });
});

describe("chart runtime file", () => {
  it("is mounted as a directory and left out of the checksum that restarts the Pods", () => {
    const helpers = fileText("helm/templates/_helpers.tpl");
    expect(helpers).toContain('{name: runtime, mountPath: {{ include "market-data.runtimeDir" . }}, readOnly: true}');
    expect(helpers).not.toContain("subPath:");
    expect(helpers).not.toContain("runtime-configmap.yaml");
  });
});

describe("chart secrets", () => {
  it("keeps them out of the environment", () => {
    const templates = fileText("helm/templates/_helpers.tpl") + fileText("helm/templates/deployment.yaml");
    expect(templates).not.toMatch(/secretRef|secretKeyRef/);
  });

  it("mounts the Secret that existingSecret names, read-only, where SECRETS_DIR says", () => {
    const helpers = fileText("helm/templates/_helpers.tpl");
    expect(helpers).toContain("- {name: SECRETS_DIR, value: /run/secrets/app}");
    expect(helpers).toContain("- {name: app-secrets, mountPath: /run/secrets/app, readOnly: true}");
    expect(fileText("helm/templates/deployment.yaml")).toContain(
      "- {name: app-secrets, secret: {secretName: {{ .Values.existingSecret }}, optional: true, defaultMode: 0400}}",
    );
    expect(fileText("helm/values.yaml")).toMatch(/^existingSecret: market-data-env$/m);
  });

  it("gives the files, which are root's, to the group the service runs as", () => {
    expect(fileText("helm/templates/deployment.yaml")).toMatch(/\(dict "uid" 1000\)[^\n]*\n(\s*#[^\n]*\n)? {8}fsGroup: 1000$/m);
  });

  it("refuses the database's connection string, which holds a password, in env", () => {
    type Schema = { properties: { env: { propertyNames: { not: { enum: string[] } } } } };
    const { env } = (JSON.parse(fileText("helm/values.schema.json")) as Schema).properties;
    expect(env.propertyNames.not.enum).toEqual(expect.arrayContaining(["DATABASE_URL", "SECRETS_DIR"]));
  });
});

describe("chart network policy", () => {
  it("is off by default, on in production and leaves the smoke test Pod out", () => {
    expect(fileText("helm/values.yaml")).toMatch(/^networkPolicy:\r?\n {2}enabled: false$/m);
    expect(fileText("helm/values-prod.yaml")).toMatch(/^networkPolicy:\r?\n {2}enabled: true$/m);
    expect(fileText("helm/templates/networkpolicy.yaml")).toContain("operator: NotIn, values: [smoke-test]");
  });
});

describe("chart memory limit", () => {
  it("leaves room for a command beside the server", () => {
    type Schema = { properties: { resources: { properties: { limits: { properties: { memory: { pattern: string } } } } } } };
    const { pattern } = (JSON.parse(fileText("helm/values.schema.json")) as Schema).properties.resources.properties.limits.properties.memory;
    const allowed = new RegExp(pattern);

    expect(["384Mi", "512Mi", "1024Mi", "1Gi"].map((memory) => allowed.test(memory))).toEqual([true, true, true, true]);
    expect(["128Mi", "256Mi", "383Mi", "384M"].map((memory) => allowed.test(memory))).toEqual([false, false, false, false]);
  });
});

describe("chart metrics port", () => {
  it("is 9464, named on the Pod, announced to Prometheus and left out of the Service", () => {
    expect(fileText("helm/values.yaml")).toMatch(/^metrics:\r?\n {2}port: 9464$/m);
    const helpers = fileText("helm/templates/_helpers.tpl");
    expect(helpers).toContain("- {name: metrics, containerPort: {{ .Values.metrics.port }}, protocol: TCP}");
    expect(helpers).toMatch(/prometheus\.io\/scrape: "true"\s+prometheus\.io\/port: \{\{ quote \.Values\.metrics\.port \}\}\s+prometheus\.io\/path: \/metrics/);
    expect(fileText("helm/templates/service.yaml")).not.toContain("metrics");
  });

  it("cannot be the API port or be set a second time", () => {
    const configmap = fileText("helm/templates/configmap.yaml");
    expect(configmap).toContain("if eq (int .Values.metrics.port) (int .Values.service.port)");
    expect(configmap).toContain("METRICS_PORT: {{ quote .Values.metrics.port }}");
    type Schema = { properties: { env: { propertyNames: { not: { enum: string[] } } }; podAnnotations: { propertyNames: { not: { pattern: string } } } } };
    const { env, podAnnotations } = (JSON.parse(fileText("helm/values.schema.json")) as Schema).properties;
    expect(env.propertyNames.not.enum).toContain("METRICS_PORT");
    expect(new RegExp(podAnnotations.propertyNames.not.pattern).test("prometheus.io/port")).toBe(true);
  });

  it("is open to the namespace monitoring", () => {
    expect(fileText("helm/values.yaml")).toMatch(/^ {2}metrics:\r?\n {4}namespace: monitoring$/m);
    expect(fileText("helm/templates/networkpolicy.yaml")).toMatch(
      /kubernetes\.io\/metadata\.name: \{\{ quote \$policy\.metrics\.namespace \}\}\s+ports:\s+- \{port: metrics, protocol: TCP\}/,
    );
  });
});

describe("chart autoscaling", () => {
  it("scales the Deployment on CPU, only when it is on, within the values", () => {
    const hpa = fileText("helm/templates/hpa.yaml");
    expect(hpa).toMatch(/^\{\{- if \.Values\.autoscaling\.enabled \}\}/);
    expect(hpa).toContain("apiVersion: autoscaling/v2");
    expect(hpa).toMatch(/scaleTargetRef:\s+apiVersion: apps\/v1\s+kind: Deployment\s+name: \{\{ include "market-data\.resourceName" \. \}\}/);
    expect(hpa).toContain("minReplicas: {{ $scaling.minReplicas }}");
    expect(hpa).toContain("maxReplicas: {{ $scaling.maxReplicas }}");
    expect(hpa).toMatch(/name: cpu\s+target:\s+type: Utilization\s+averageUtilization: \{\{ \$scaling\.targetCPUUtilizationPercentage \}\}/);
  });

  it("leaves the number of Pods to the autoscaler and never starts a third one in a rollout", () => {
    const deployment = fileText("helm/templates/deployment.yaml").replace(/\r/g, "");
    expect(deployment).toMatch(/\{\{- if not \.Values\.autoscaling\.enabled \}\}\n(\s*#[^\n]*\n)? {2}replicas: \{\{ \.Values\.replicaCount \}\}\n\s*\{\{- end \}\}/);
    expect(deployment).toMatch(/type: RollingUpdate\n\s+rollingUpdate:\n(\s*#[^\n]*\n)* +maxSurge: 0\n +maxUnavailable: 1/);
  });

  it("is on in prod and off elsewhere, and cannot go past the two Pods the database has connections for", () => {
    expect(fileText("helm/values.yaml")).toMatch(/^autoscaling:\r?\n {2}enabled: false$/m);
    expect(fileText("helm/values-prod.yaml")).toMatch(/^autoscaling:\r?\n {2}enabled: true$/m);
    type Schema = { properties: { autoscaling: { properties: { maxReplicas: { maximum: number } } } } };
    expect((JSON.parse(fileText("helm/values.schema.json")) as Schema).properties.autoscaling.properties.maxReplicas.maximum).toBe(2);
  });
});
