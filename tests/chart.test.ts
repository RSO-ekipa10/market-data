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
  it("takes them from the Secret that existingSecret names", () => {
    expect(fileText("helm/templates/_helpers.tpl")).toContain("- secretRef: {name: {{ .Values.existingSecret }}, optional: true}");
    expect(fileText("helm/values.yaml")).toMatch(/^existingSecret: market-data-env$/m);
  });

  it("refuses the database's connection string, which holds a password, in env", () => {
    type Schema = { properties: { env: { propertyNames: { not: { enum: string[] } } } } };
    const { env } = (JSON.parse(fileText("helm/values.schema.json")) as Schema).properties;
    expect(env.propertyNames.not.enum).toContain("DATABASE_URL");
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
