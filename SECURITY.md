# Security Policy

## Local-First & Execution Scope

- **Local-First ≠ Completely Offline**: Agent Chat keeps your local workspace, ComfyUI workflows, and local bot configs on your machine, but connecting to external LLM APIs, cloud relay servers, or Civitai will send the corresponding requests to those third-party services.
- **Local CLI Agents**: Granting `full-auto` or `workspace-write` permission allows connected CLI agents to modify files or run commands within your configured workspace. Use `readonly` when testing untrusted prompts.
- **Extensions (`extensions/*.ext.json`)**: User extension packs are strictly declarative JSON (no arbitrary JavaScript execution). Built-in hardware monitor and local management endpoints are restricted to direct loopback (`localOnly: true`).

## Reporting a Vulnerability

If you discover a security vulnerability (e.g. XSS, SSRF, path traversal, or auth bypass), please **do not open a public issue** with exploit details. Instead, contact the maintainers privately via GitHub Security Advisories or the project contact channels so we can patch and coordinate disclosure responsibly.
