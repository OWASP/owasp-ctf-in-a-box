- **Security: the test toolchain's vite is pinned to 8.1.7 and the build toolchain's semver 6 to 6.3.2 (#936).**
  vite 8.1.6 is affected by GHSA-p4f5-76q4-ffq7 (critical, remote code
  execution through a network-exposed dev server) and semver 6.3.1 by
  GHSA-rfgr-cjwv-66j6 (ReDoS in range parsing). Only tests load vite and only
  the build and lint toolchain loads semver 6, but the app image ships the
  whole `node_modules`. Nothing to change on the box beyond the next image
  build.
