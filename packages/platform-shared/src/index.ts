// @nexbuild/platform-shared — contracts shared by platform-server, platform-worker and platform-web.
// Root entry is browser-safe. Node-only subpaths are imported explicitly and never re-exported here:
//   "@nexbuild/platform-shared/schema"   drizzle Postgres schema
//   "@nexbuild/platform-shared/crypto"   provider api_key vault
//   "@nexbuild/platform-shared/storage"  S3-compatible object store (pulls in @aws-sdk/client-s3)
export * from "./api.ts";
export * from "./constants.ts";
export * from "./events.ts";
export * from "./queue.ts";
export { PLATFORM_SHARED_VERSION } from "./version.ts";
