// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 suhong
// Author: suhong

// The desktop P1 bundle contains no runtime npm dependencies. Returning false
// tells electron-builder that node_modules are handled outside its packager, so
// it skips dependency collection instead of walking the monorepo workspace root.
module.exports = async function beforeBuild() {
  return false;
};