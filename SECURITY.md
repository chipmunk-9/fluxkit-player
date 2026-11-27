# Security policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | ✅ |

## Reporting a vulnerability

Please do not open a public issue for security-sensitive reports.

Use the repository's **private security advisory** (GitHub → Security →
Advisories → Report a vulnerability), or contact the maintainers privately.
Include:

- affected version;
- a minimal reproduction (URL/protocol/codec if relevant);
- impact and any suggested fix.

We aim to acknowledge reports within 72 hours.

## Scope notes

- FluxKit runs entirely in the browser; it does not proxy or store media.
- The optional development proxy (`FLUXKIT_DEV_PROXY_TARGET`) is for local
  debugging only and must never be exposed to untrusted networks.
- Self-signed HTTPS origins are a deployment concern; the library does not
  bypass certificate validation.
