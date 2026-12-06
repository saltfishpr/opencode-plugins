import { Contract, Registry, type MountedSession, type SessionScreen } from "@opencode/plugin/gui";
import type { JSX } from "solid-js";

export type FooterSide = "left" | "right";

export type FooterVisibility = "session" | "always";

/**
 * Reactive input passed to `FooterItem.render`. Do not destructure: `session` and `screen` are reactive getters.
 */
export interface FooterRenderInput {
  /** The currently mounted session, or undefined on Home / new session. */
  readonly session: MountedSession | undefined;
  /** The currently mounted session screen, or undefined when none is routed. */
  readonly screen: SessionScreen | undefined;
}

/**
 * A UI item contributed to the OpenCode Desktop footer via `ctx.add(FooterItem, item)`.
 *
 * Users can override each item's visibility, side, and order in Settings › Footer.
 * Components that call `usePlugin()` inside `render` or `preview` must be wrapped with `bindPlugin`.
 */
export interface FooterItem {
  /**
   * Globally unique stable id across plugins (e.g. `"my-plugin.status"`).
   * Built-ins reserve `"server"`, `"path"`, and `"branch"`; duplicate ids are ignored in contribution order.
   */
  readonly id: string;
  /** Label shown in Settings › Footer. Read from a getter to follow locale changes. Defaults to `id`. */
  readonly title?: string;
  /** Optional description shown under `title` in Settings › Footer. Read from a getter to follow locale changes. */
  readonly description?: string;
  /** Default side of the footer bar. Defaults to `"right"`. */
  readonly side?: FooterSide;
  /** Default ascending sort order within its side; ties preserve contribution order. Defaults to `0`. */
  readonly order?: number;
  /** Whether the item is enabled before the user overrides it. Defaults to `true`. */
  readonly defaultEnabled?: boolean;
  /**
   * When the item can appear in the footer.
   * - `"session"` (default): only when a session is active.
   * - `"always"`: also on Home and new session screens.
   */
  readonly visibility?: FooterVisibility;
  /** Renders the item inside the footer bar. Wrapped in an ErrorBoundary by `opencode-footer`. */
  render(input: FooterRenderInput): JSX.Element;
  /**
   * Optional static preview shown in Settings › Footer. Falls back to a chip displaying `title || id`.
   * Takes no meaningful props; the parameter exists so `bindPlugin`-wrapped components remain assignable.
   */
  preview?(props: Record<string, never>): JSX.Element;
}

/**
 * Registry of items rendered in the OpenCode Desktop footer.
 */
export const FooterItem = Registry.define<FooterItem>("opencode-footer.item");

/**
 * In-process contract provided by `opencode-footer` so other plugins can detect whether the footer is active
 * (e.g. to fall back to `session.header` when the footer plugin is not installed or disabled).
 */
export interface FooterApi {
  /**
   * Reactive check for whether an item with `id` is currently enabled under user settings.
   * An id with no registered item and no user override reads as `true`.
   */
  isEnabled(id: string): boolean;
  /**
   * Reactive check for which side an item with `id` is currently assigned to under user settings.
   * An id with no registered item and no user override reads as `"right"`.
   */
  side(id: string): FooterSide;
}

/**
 * Contract token provided by `opencode-footer`. Read with `ctx.use(Footer)`.
 */
export const Footer = Contract.define<FooterApi, "opencode-footer">("opencode-footer");
