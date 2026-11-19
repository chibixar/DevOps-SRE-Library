# Deep Dive: Helm Templating Internals

## The Rendering Pipeline

`helm install`/`helm template` performs several distinct phases before any manifest reaches the Kubernetes API:

1. **Value merging**: default `values.yaml`, any `-f additional-values.yaml` files (merged in the order specified, later files override earlier), and any `--set key=value` flags (highest precedence, applied last) are merged into a single values context.
2. **Template rendering**: Go's `text/template` engine (with Helm's added Sprig function library and Helm-specific functions) processes every file under `templates/`, substituting `{{ }}` expressions against the merged values context plus built-in objects (`.Release`, `.Chart`, `.Files`, `.Capabilities`).
3. **YAML parsing and validation**: the rendered text output is parsed as YAML — a template that renders syntactically invalid YAML (common with incorrect indentation inside conditionals/loops) fails at this stage with often-cryptic YAML parsing errors rather than a clear "your template logic is wrong" message.
4. **Hook and resource ordering**: Helm sorts resources by kind (a built-in ordering: Namespaces before everything else, CRDs before CRs, etc.) and processes any defined lifecycle hooks (`pre-install`, `post-install`, `pre-upgrade`, etc.).
5. **Apply**: resources are submitted to the Kubernetes API, and the resulting release state (what was installed, with which values) is recorded as a Secret (default) in the release's namespace.

```bash
helm template ./mychart -f values-prod.yaml --debug   # shows the fully rendered output AND the computed values context used
```

---

## Go Templating Mechanics: Pipelines and Scope

Helm templates use Go's template pipeline syntax, where `|` chains output from one function/value into the next (conceptually similar to shell pipes):

```yaml
name: {{ .Values.name | lower | quote }}
```

This takes `.Values.name`, lowercases it, then wraps it in quotes — read left to right, each stage's output becomes the next stage's input.

**Scope (`.`) changes inside control structures** is one of the most common sources of templating bugs:

```yaml
{{- range .Values.items }}
name: {{ .name }}        # here, "." refers to the current item in the range, NOT the root context anymore
{{- end }}
```

Inside a `range` (or `with`) block, `.` is rebound to the current iteration item/matched value — any reference to the *original* root context (e.g. `.Release.Name`) inside that block must use `$` (Helm/Go-template's alias for the root context, captured automatically at template entry) instead of `.`:

```yaml
{{- range .Values.items }}
name: {{ .name }}-{{ $.Release.Name }}    # $ preserves access to root context even inside the range's rebound scope
{{- end }}
```

Forgetting this `$`-vs-`.` distinction inside nested `range`/`with` blocks is one of the single most common Helm templating mistakes, typically manifesting as a confusing "nil pointer evaluating interface {}" error when the template tries to access a field on the now-rebound `.` that doesn't exist on the current loop item.

---

## Whitespace Control: `{{-` and `-}}`

Go templates, by default, leave the literal whitespace/newlines surrounding `{{ }}` tags in the output — for YAML, where indentation is semantically meaningful, this frequently produces invalid YAML from otherwise-correct template logic:

```yaml
{{ if .Values.enabled }}
key: value
{{ end }}
```

Without whitespace trimming, this renders with extra blank lines (the lines containing `{{ if }}` and `{{ end }}` leave behind their surrounding whitespace even though the tag itself produces no visible output) — usually harmless for blank lines specifically, but the equivalent problem inside more complex nested structures can produce genuinely invalid YAML (extra or missing indentation).

```yaml
{{- if .Values.enabled }}
key: value
{{- end }}
```

The `-` immediately inside `{{` or before `}}` trims adjacent whitespace (including newlines) on that side:

| Marker | Trims |
|---|---|
| `{{-` | Whitespace *before* the tag |
| `-}}` | Whitespace *after* the tag |

> **Gotcha:** consistently using `{{-`/`-}}` throughout a chart's templates is standard practice specifically to avoid whitespace-induced YAML validity issues, though it requires care to avoid accidentally trimming *needed* whitespace (e.g. collapsing two lines that should remain separate).

---

## Named Templates and `_helpers.tpl`

Reusable template snippets are defined via `define` (conventionally in a file prefixed with `_`, like `_helpers.tpl`, which Helm doesn't treat as a standalone manifest since it produces no directly-renderable resource on its own) and invoked via `template` or `include`:

```yaml
{{/* _helpers.tpl */}}
{{- define "mychart.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
```

```yaml
# deployment.yaml
metadata:
  labels:
    {{- include "mychart.labels" . | nindent 4 }}
```

**Why `include` is almost always preferred over the older `template` action:**

| | `template` | `include` |
|---|---|---|
| Kind in Go's template model | An action, not a function | Helm's own addition, a function |
| Usable within a pipeline | No — you can't chain its output through `\| nindent 4` or any other function | Yes — named template output can be piped through further functions |
| Indentation control (`nindent`) | Not possible | Essential for inserting a reusable block into a specific YAML context that requires particular indentation |

**`nindent` vs `indent`**: `indent N` indents every line of the input by N spaces; `nindent N` does the same but *also* prepends a newline first — necessary when inserting multi-line content after a YAML key where the first line needs to start on its own new line rather than continuing on the same line as the key, which is the overwhelmingly common case for inserting a block of labels/annotations under a `labels:` key.

---

## Subcharts and Value Propagation

A chart can declare dependencies on other charts (subcharts) via `Chart.yaml`, with values scoped by the subchart's name in the parent's `values.yaml`:

```yaml
# Chart.yaml
dependencies:
  - name: postgresql
    version: "12.x.x"
    repository: "https://charts.bitnami.com/bitnami"
```

```yaml
# parent values.yaml
postgresql:
  auth:
    database: myapp
```

Values under the `postgresql:` key in the parent's `values.yaml` are passed down to the `postgresql` subchart's own template context (as if they were set directly in the subchart's `values.yaml`) — this namespacing-by-subchart-name is the mechanism enabling value configuration of third-party/vendored subcharts without modifying their source.

**`global` values** are the exception to this namespacing, explicitly propagated to *every* subchart (and the parent) without needing per-subchart namespacing:

```yaml
global:
  imageRegistry: myregistry.example.com
```

A value under `global:` is accessible in any chart/subchart in the dependency tree as `.Values.global.imageRegistry` — used for values that genuinely need to be consistent across an entire chart hierarchy (a shared image registry override, a common environment label) rather than scoped to one specific subchart.

---

## Hooks: Lifecycle-Triggered One-Off Resources

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: db-migrate
  annotations:
    "helm.sh/hook": pre-upgrade
    "helm.sh/hook-weight": "-5"
    "helm.sh/hook-delete-policy": hook-succeeded
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: myapp:migrate
```

Hooks are regular Kubernetes resources annotated to run at specific points in the release lifecycle (`pre-install`, `post-install`, `pre-upgrade`, `post-upgrade`, `pre-rollback`, `post-rollback`, `pre-delete`, `post-delete`).

- **Execution** — Helm applies them outside the normal templates rendering/apply flow, waiting for hook resources (typically Jobs) to reach completion before proceeding with the main release operation.
- **`hook-weight`** — controls relative ordering among multiple hooks at the same lifecycle point (lower weights run first), analogous to ArgoCD's sync-wave mechanism covered in the ArgoCD deep-dive.

**Gotcha — hooks are NOT tracked as part of the release's managed resources by default:**

- **Ownership** — a hook resource (e.g. the migration Job above) is not included in `meta.helm.sh/release-name`/`meta.helm.sh/release-namespace` ownership the same way regular templated resources are.
- **Leftovers** — the default delete policy is `before-hook-creation`: a same-named hook is replaced on the next run, but the last one stays behind, also after `helm uninstall`.
- **Fix** — add `hook-succeeded` (with `before-hook-creation`) or set a Job TTL if completed hooks should not linger.

---

## Linting and Validation Before Deployment

```bash
helm lint ./mychart                                    # catches common chart structural issues
helm template ./mychart --dry-run=server               # (requires cluster access) validates rendered output against the live API's schema/CRDs
helm template ./mychart | kubeconform -strict           # standalone schema validation without requiring cluster access
```

| Check | Catches | Misses |
|---|---|---|
| `helm lint` | Chart-authoring issues (missing required values, malformed Chart.yaml) | Issues only visible after rendering with specific real values (a conditional that only breaks when a particular combination of values is set) |
| `helm template` with the actual target environment's values file + a separate schema validator | Rendering-time-specific issues that `lint` alone won't surface | — |

> **Gotcha:** `helm lint` passing is not evidence the chart renders correctly for prod values — the `helm template` + schema-validator combination is the standard pre-merge CI check for Helm chart changes in mature pipelines.
