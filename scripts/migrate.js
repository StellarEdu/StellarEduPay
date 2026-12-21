#!/usr/bin/env node
'use strict';

/**
 * Thin delegate for local development.
 *
 * backend/scripts/migrate.js is the ONLY migration implementation in this
 * repository. It ships in the production image and is used by Docker/Kubernetes
 * deploy flows. This repo-root script exists solely to preserve the existing
 * local workflow and forwards to the backend entrypoint without duplicating any
 * migration logic.
 */

const path = require('path');
const { spawnSync } = require('child_process');

const backendScript = path.join(__dirname, '../backend/scripts/migrate.js');
const result = spawnSync(process.execPath, [backendScript, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  console.error('[migrate] Failed to launch backend migration CLI:', result.error);
  process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);