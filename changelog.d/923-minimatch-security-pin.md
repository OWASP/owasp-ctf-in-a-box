- **Security: the lint toolchain's minimatch is pinned to 11.0.13 (#923).**
  The app image ships it with the rest of `node_modules`, and 11.0.1 is
  affected by GHSA-cf2h-pxjq-68xw (high) and GHSA-c859-jr93-m5j4. Only lint
  loads it. Nothing to change on the box beyond the next image build.
