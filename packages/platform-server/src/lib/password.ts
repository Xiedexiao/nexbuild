// Password hashing delegates to the frozen shared implementation so server and worker
// always agree on the scrypt parameters and the `scrypt$N$r$p$salt$hash` storage format.
// See packages/platform-shared/src/crypto.ts (FROZEN CONTRACT — do not fork).
export { hashPassword, verifyPassword } from "@nexbuild/platform-shared/crypto";
