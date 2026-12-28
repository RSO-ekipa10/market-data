import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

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

describe("chart traces", () => {
  type Schema = { properties: { tracing: { properties: { endpoint: { pattern: string } } }; env: { propertyNames: { not: { enum: string[] } } } } };
  type Values = { tracing: { endpoint: string }; networkPolicy: { egress: { tempo: object } } };
  const values = parse(fileText("helm/values.yaml")) as Values;
  const schema = JSON.parse(fileText("helm/values.schema.json")) as Schema;

  it("go nowhere by default, and to an address that env cannot set a second time", () => {
    expect(values.tracing).toEqual({ endpoint: "" });
    expect(fileText("helm/templates/configmap.yaml")).toMatch(/\{\{- with \.Values\.tracing\.endpoint \}\}\s+OTEL_EXPORTER_OTLP_ENDPOINT: \{\{ quote \. \}\}\s+\{\{- end \}\}/);
    expect(schema.properties.env.propertyNames.not.enum).toEqual(expect.arrayContaining(["OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]));
    const allowed = new RegExp(schema.properties.tracing.properties.endpoint.pattern);
    expect(["", "http://tempo.monitoring:4318", "tempo:4318", "http://user:secret@tempo:4318"].map((address) => allowed.test(address))).toEqual([true, true, false, false]);
  });

  // Without the rule the traces vanish and nothing says so.
  it("may leave the Pod for the namespace monitoring, by a rule that is there only with an address", () => {
    expect(values.networkPolicy.egress.tempo).toEqual({ namespaceLabels: { "kubernetes.io/metadata.name": "monitoring" }, port: 4318 });
    const policy = fileText("helm/templates/networkpolicy.yaml").replace(/\r/g, "");
    const [before = "", block = ""] = policy.split("    {{- with $.Values.tracing.endpoint }}\n");
    const rule = block.slice(0, block.lastIndexOf("    {{- end }}\n    - to:"));
    expect(before).not.toContain("$policy.egress.tempo");
    expect(rule).toMatch(/- to:\n\s+- namespaceSelector:\n\s+matchLabels:\n\s+\{\{- toYaml \$policy\.egress\.tempo\.namespaceLabels \| nindent 14 \}\}\n\s+ports:\n\s+- \{port: \{\{ \$policy\.egress\.tempo\.port \}\}, protocol: TCP\}/);
  });

  // The rendered chart, where helm is installed.
  describe.skipIf(spawnSync("helm", ["version"]).status !== 0)("rendered with the prod values", () => {
    const render = (endpoint: string) => {
      const chart = fileURLToPath(new URL("../helm", import.meta.url));
      const settings = ["env.AUTH_ISSUER=https://chance.example/realms/chance", `tracing.endpoint=${endpoint}`].flatMap((setting) => ["--set", setting]);
      const { status, stdout, stderr } = spawnSync("helm", ["template", "market-data", chart, "-f", join(chart, "values-prod.yaml"), ...settings], { encoding: "utf8" });
      const documents = parseAllDocuments(stdout).map((document) => document.toJS() as { kind: string; spec: { egress: object[] }; data: Record<string, string> } | null);
      return { status, stderr, egress: documents.find((document) => document?.kind === "NetworkPolicy")?.spec.egress ?? [], stdout };
    };
    const toTempo = { to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "monitoring" } } }], ports: [{ port: 4318, protocol: "TCP" }] };

    it("opens the way to the address, and nothing without one", () => {
      const [without, sending] = [render(""), render("http://tempo.monitoring:4318")];
      expect(without.egress).toHaveLength(4);
      expect(without.egress).not.toContainEqual(toTempo);
      expect(without.stdout).not.toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
      expect(sending.egress).toHaveLength(5);
      expect(sending.egress).toContainEqual(toTempo);
      expect(sending.stdout).toContain('OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo.monitoring:4318"');
    });

    it.each([["http://tempo.monitoring:4319", "4319"], ["http://10.0.0.5", "80"], ["https://tempo2", "443"]])("refuses %s, whose port the rule does not open", (endpoint, port) => {
      const { status, stderr } = render(endpoint);
      expect(status).not.toBe(0);
      expect(stderr).toContain(`networkPolicy.egress.tempo.port must be the port of tracing.endpoint, ${port}`);
    });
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

  it("puts the second Pod on another machine when there is one", () => {
    expect(fileText("helm/templates/deployment.yaml").replace(/\r/g, "")).toMatch(
      /^ {6}topologySpreadConstraints:\n {8}- maxSkew: 1\n {10}topologyKey: kubernetes\.io\/hostname\n {10}whenUnsatisfiable: ScheduleAnyway\n {10}labelSelector:\n {12}matchLabels: \{\{- \$selector \| nindent 14 \}\}\n/m,
    );
  });

  it("is on in prod and off elsewhere, and cannot go past the two Pods the database has connections for", () => {
    expect(fileText("helm/values.yaml")).toMatch(/^autoscaling:\r?\n {2}enabled: false$/m);
    expect(fileText("helm/values-prod.yaml")).toMatch(/^autoscaling:\r?\n {2}enabled: true$/m);
    type Schema = { properties: { autoscaling: { properties: { maxReplicas: { maximum: number } } } } };
    const { maximum } = (JSON.parse(fileText("helm/values.schema.json")) as Schema).properties.autoscaling.properties.maxReplicas;
    expect(maximum).toBe(2);
    // The role may hold 10, and one has to stay free.
    const { env } = parse(fileText("helm/values.yaml")) as { env: { DATABASE_POOL_MAX: string } };
    expect(maximum * Number(env.DATABASE_POOL_MAX)).toBeLessThan(10);
  });
});

describe("chart startup probe", () => {
  it("waits longer than the start goes on trying to reach the database", () => {
    const main = fileText("src/main.ts");
    const constant = (name: string): number => Number(new RegExp(`const ${name} = (\\d+);`).exec(main)![1]);
    // Each attempt may also wait 3 s for its connection (createMigrationPool).
    const trying = constant("MIGRATION_ATTEMPTS") * (constant("MIGRATION_PAUSE_MS") + 3000);
    const { probes } = parse(fileText("helm/values.yaml")) as { probes: { startup: { periodSeconds: number; failureThreshold: number } } };

    expect(probes.startup.periodSeconds * probes.startup.failureThreshold * 1000).toBeGreaterThan(trying);
  });
});
