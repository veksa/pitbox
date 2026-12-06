// Doctor: failure signatures with remedies. A rule checks one thing and may carry a fix, so a problem
// someone solved once is solved by a tool the next time instead of rediscovered.

import type {PitboxConfig} from '../config/schema.ts';
import type {AndroidDriver} from '../drivers/android/driver.ts';
import type {ServiceManager} from '../stand/services.ts';

export type Severity = 'error' | 'warn' | 'info';

export type Finding = {
  rule: string;
  severity: Severity;
  message: string;
  /** What to do about it, in one line. */
  hint?: string;
  /** Applies the remedy; returns what it did. */
  fix?: () => Promise<string>;
};

export type DoctorContext = {
  root: string;
  config: PitboxConfig;
  /** Keys in the config pitbox does not know, dropped when it was read (`LoadedConfig.unknownKeys`). */
  unknownKeys?: string[];
  services: ServiceManager;
  /** Undefined when adb is not installed. */
  android?: AndroidDriver;
  exposedPorts: number[];
  /** Whether another session holds the device: doctor neither checks nor fixes it. Undefined: none is. */
  othersHold?: (serial: string, instance?: string) => boolean;
  /** Whether each device's forwards really carry data, and through what. */
  forwardHealth?: () => Promise<{serial: string; via: 'reverse' | 'relay'; carries: boolean}[]>;
  /** Whether a phone is offline through `network offline`: its stand forwards are removed on purpose. */
  offline?: (serial: string) => boolean;
  /** Moves an emulator's forwards onto the runner relay. */
  useRelay?: (serial: string) => Promise<string>;
  /** System dialogs on top of each device ("… isn't responding"), and a way to dismiss one. */
  systemDialogs?: () => Promise<{serial: string; title: string}[]>;
  dismissDialog?: (serial: string) => Promise<string>;
  /** Whether the app that started pitbox may drive Mac apps (Accessibility) and take their images (Screen Recording). */
  macPermissions?: () => Promise<{accessibility: boolean; screen: boolean; host: string}>;
  /**
   * The physical iPhones and iPads paired with this Mac that no other session holds: connected or not, whether their
   * screen is locked, Developer Mode's note; and the Apple Development teams that can sign the runner for them.
   */
  physicalApple?: () => Promise<{devices: {udid: string; name: string; connected: boolean; lock?: string; note?: string}[]; teams: string[]; team?: string}>;
  /** The daemon's pitbox version and the clients of another version that called it lately. */
  daemonClients?: () => {version: string; strangers: {version: string; agoMs: number}[]};
};

export type Rule = {
  id: string;
  title: string;
  check: (ctx: DoctorContext) => Promise<Finding[]>;
};
