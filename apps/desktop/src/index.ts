// SPDX-License-Identifier: Apache-2.0
export {
  DESKTOP_ALLOWED_BROWSER_BINARIES,
  buildBrowserCandidateSpecs,
  buildChromiumAppModeArgs,
  findInstalledChromiumBrowser,
  type BrowserDiscoveryOptions,
  type BuildChromiumAppArgsOptions,
  type ChromiumBrowserKind,
  type DiscoveredChromiumBrowser,
} from './browser-discovery.js';

export {
  createDefaultDesktopCliIo,
  runDesktopCli,
  type DesktopCliIo,
} from './cli.js';

export {
  DesktopAppLauncher,
  launchDesktopStudio,
  resolveDefaultWebDistDir,
  type DesktopLaunchMode,
  type DesktopLaunchResult,
  type DesktopLauncherOptions,
  type LoopbackVerificationSummary,
} from './launcher.js';

export {
  acquireSingleInstanceLock,
  defaultIsProcessAlive,
  releaseSingleInstanceLock,
  type AcquireSingleInstanceLockOptions,
  type SingleInstanceLockHandle,
  type SingleInstanceLockMetadata,
} from './single-instance-lock.js';

export {
  checkTauriBuildReadiness,
  getDefaultDesktopRootDir,
  loadTauriConfig,
  loadTauriDefaultCapability,
  validateTauriSecurityConfig,
  type TauriBuildReadinessOptions,
  type TauriBuildReadinessReport,
  type TauriBuildReadinessStatus,
  type TauriCapabilityFile,
  type TauriConfigFile,
  type TauriSecurityValidationResult,
  type ToolchainBinaryProbe,
} from './tauri-readiness.js';
