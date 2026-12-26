# Security Policy

## Supported versions

Security fixes are released for the latest version of [`@aravhawk/cc-switch`](https://www.npmjs.com/package/@aravhawk/cc-switch) on npm. Upgrade before reporting if you are on an older one.

## Reporting a vulnerability

**Never report security vulnerabilities through public GitHub issues or public pull requests.** Report them privately:

- [GitHub Private Vulnerability Reporting](https://github.com/aravhawk/cc-switch/security/advisories/new) (preferred)
- Email: security@aravjain.dev

Include the cc-switch version, operating system, Node.js version, steps to reproduce and the impact you expect. Remove real API keys and tokens from anything you send.

## Scope

cc-switch handles API keys and rewrites Claude Code and Codex CLI configuration, so these are of particular interest:

- A key printed, logged, sent anywhere other than the profile's own base URL, or written to a file readable by other users
- Writes or deletions outside the profile being operated on, including through symlinks or crafted profile names
- One profile, parallel session or Codex account reading or changing another's credentials or history

Storing API keys in plain text in `settings.json` is expected: that is where Claude Code reads them. Vulnerabilities in Claude Code, Codex CLI or a model provider should be reported to their vendors.
