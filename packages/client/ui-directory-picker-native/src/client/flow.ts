/**
 * Definition component of the `directory.browser.native` Factory
 * (package-internal; the `./client` surface exposes only the Loader exports).
 * Same-package tests exercise it directly through this module.
 */
import { useEffect, useRef } from 'react'
import type { ReactElement } from 'react'
// Type-only: the owner contract of the directory-flow holes.
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'

/** Injected face: the native chooser call the flow drives (bound in apply's closure). */
export interface NativeFlowInjected {
  /** Open the local desktop or Host single-directory chooser. */
  pick: () => Promise<string | null>
}

/** The definition reads only its input props (owner conversation) and injected face. */
export type NativeDirectoryFlowProps = DirectoryFlowOwnerProps & NativeFlowInjected

/**
 * Renderless definition component: each rising `open` edge runs exactly one pick and
 * reports exactly one outcome; the ref arms once per open so re-renders (and
 * an adoption keeping `open` true while `busy`) never launch a second
 * chooser. The owner withdrawing `open` re-arms the next request.
 * @param props - owner conversation plus the injected pick call.
 * @returns nothing — the native chooser renders on the host display.
 */
export function NativeDirectoryFlow(props: NativeDirectoryFlowProps): ReactElement | null {
  const { open, pick } = props
  const request = useRef<symbol | undefined>(undefined)
  // Callbacks ride a ref so the settled pick reports through the owner's
  // latest handlers, not the ones captured when the chooser opened.
  const outcome = useRef(props)
  outcome.current = props
  // Unmount (HMR replacing the occupant) discards settlements wholesale: the
  // dead instance must neither adopt a path nor drive the owner's error
  // surface. The wire carries no per-request abort, so the native chooser
  // survives until answered — its answer just lands nowhere; the replacement
  // instance re-arms under the owner's still-open request. An injected-face
  // identity change alone (re-registration) keeps the pending settlement:
  // the native chooser is still the same dialog.
  const alive = useRef(true)
  useEffect(() => {
    // StrictMode's development replay runs the cleanup once before the real
    // lifetime: re-arm on setup or every outcome would be discarded.
    alive.current = true
    return () => { alive.current = false }
  }, [])
  useEffect(() => {
    if (!open) {
      request.current = undefined
      return
    }
    if (request.current !== undefined) return
    const token = Symbol()
    request.current = token
    const trigger = document.activeElement
    const current = () => alive.current && outcome.current.open && request.current === token
    const restoreFocus = () => {
      if (trigger instanceof HTMLElement && trigger.isConnected && document.activeElement === document.body) {
        trigger.focus({ preventScroll: true })
      }
    }
    pick().then(
      (path) => {
        if (!current()) return
        if (path !== null) outcome.current.onPicked(path)
        else {
          outcome.current.onCancel()
          restoreFocus()
        }
      },
      (reason: unknown) => {
        if (!current()) return
        outcome.current.onError(reason instanceof Error ? reason.message : String(reason))
        restoreFocus()
      },
    )
  }, [open, pick])
  return null
}
