# Security

Please report vulnerabilities privately (GitHub security advisories on this repository) rather than in public issues.
Include the affected package and version, and a reproduction if possible. You'll get an answer within a week.

Scope notes:

- The search Worker compares API keys in constant time and never logs request bodies. Keep keys in Worker secrets.
- Service-binding RPC is unauthenticated by design (bindings are private to your account).
- Highlights escape HTML by default (`escapeHtml: true`); if you turn that off, escape before rendering.
- All SQL uses bound parameters; identifiers come from validated index and field names only.
