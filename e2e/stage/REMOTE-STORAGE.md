# Real S3 acceptance handoff

The current Stage phases explicitly use local uploads. They do not test S3, and a MinIO endpoint is not a substitute. Do not inject cloud credentials into the local-storage diagnostic or infer authorization from repository access.

Before a separate remote-storage run, the resource owner must supply the non-production bucket/region, approved object namespace and expiry, identity delivery mechanism, permitted download route (S3 presign or existing CDN), cleanup owner and cost/size limits. Record the approved source and candidate SHAs separately. Credentials, signed URLs and raw browser traces remain private; public evidence contains synthetic IDs, hashes, bytes, HTTP status and timing only.

The existing application writes document uploads/copies beneath `workspaces/<workspace UUID>/...`; it has no arbitrary `S3_PREFIX` setting. Provision the synthetic workspace first, then authorize that exact prefix, or provide an approved dedicated test bucket. Do not treat an unrelated prefix as supported, rename object keys in the test, broaden IAM to the whole existing bucket, or replace the application's storage implementation. If the owner requires a new prefix feature, return that concrete requirement to the parent before changing the storage contract. Identity injection must be checked against the candidate's real credential-loading path, including whether session credentials are supported; do not silently substitute a long-lived key.

The internal converter networks remain isolated. Actual S3 requires a separately reviewed API/runner egress path to the approved provider. Do not change the converter networks or attach them to a public bridge. The present all-internal Compose topology is intentionally insufficient for external S3 and must not be reported as such a run.

The remote-storage matrix must use actual product APIs and browser downloads:

1. Upload synthetic PNG and non-image bytes; verify object metadata, persisted attachment ID, byte length and SHA-256 within the authorized workspace prefix. Assert a cross-workspace read is denied using a second synthetic account, without probing unrelated real objects.
2. Save a mixed document, create versions and clone a private copy. Remove the original source attachment/context and verify retained historical bytes, restore, and independent copy bytes remain accessible only to authorized users.
3. Download DOCX, PDF and the resource ZIP from a fixed version. Compare actual embedded resource hashes; move the ZIP and open its reader in a fresh offline browser context. Record real presigned expiry/revocation behavior rather than a simulated redirect.
4. Delete the last synthetic reference and run the existing scoped cleanup path. Verify only the manifest's owned keys disappear. Do not perform a bucket-wide delete or use sweep totals as the assertion. On partial failure, retain the exact owned-key manifest for the designated cleanup owner.

These are pending test prerequisites and acceptance steps, not an implemented S3 driver or a passing result. The parent coordinates resource approval; development continues on independent Stage and native checks meanwhile.
