---
title: Feature Guides
---

# AppTheory Feature Guides

These pages cover public AppTheory capabilities that extend the core runtime without changing the fixed getting-started
or API-reference surface.

Use this section when you need canonical guidance for a named runtime feature rather than the base HTTP/Lambda
contract.

## Current feature guides

- [SecureApp Closed-Default Routing](./secure-app.md)
- [Concurrency and Request Isolation](./concurrency.md)
- [MCP Server Umbrella Construct](./mcp-server-construct.md)
- [Namespace Install Parameters](./install-parameters.md)
- [S3 Versioned Artifact Ingress](./s3-versioned-ingress.md)
- [Sanitization](./sanitization.md)
- [Refusal Outcomes](./refusal-outcomes.md)
- [Observability Hooks](./observability.md)
- [Logging Profiles](./logging-profiles.md)
- [Resource Naming](./resource-naming.md)
- [Security Hub Defaults](./security-hub-defaults.md)
- [Logging and Visibility](./logging-and-visibility.md)
- [Jobs Ledger](./jobs-ledger.md)
- [Event Workload Contracts](./event-workloads.md)
- [Object Store Helper](./object-store.md)
- [AWS Runtime Hardening Helpers](./aws-runtime-hardening.md)
- [AWS Lambda MicroVM Golden Path](./lambda-microvm-contract-foundation.md)

## Boundary

Keep public feature-specific guides under `docs/features/**` so KnowledgeTheory can ingest them as a stable category.
Package-local examples may exist elsewhere, but this directory is the canonical external feature-doc root.
