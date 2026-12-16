/** Window-owned workspace directory dialogs for the local Desktop renderer. */

import { BrowserWindow, dialog, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron'
import { DESKTOP_IPC, assertDesktopSender } from './ipc.ts'

/**
 * Install the application-lifetime directory picker IPC handler.
 * @param getWindow - Current local application window; shell pages and subframes cannot open dialogs.
 * @param refreshMenu - Rebuild the application menu when the macOS folder sheet opens or closes.
 * @returns Menu items for the current window, including Escape only during its folder sheet.
 */
export function installDesktopDirectoryPicker(
  getWindow: () => BrowserWindow | undefined,
  refreshMenu: () => void,
): (cancelLabel: string) => MenuItemConstructorOptions[] {
  const sheets = new WeakMap<BrowserWindow, () => void>()
  // The macOS file list can consume Escape. Let the native first responder
  // handle cancellation, including any subsidiary field the user is editing.
  function watchSheet(window: BrowserWindow) {
    const cancel = () => {
      // The key window is an AppKit sheet, so Electron has no focused BrowserWindow.
      if (sheets.get(window) === cancel && window === getWindow() && !window.isDestroyed()
        && BrowserWindow.getFocusedWindow() === null) {
        Menu.sendActionToFirstResponder('cancelOperation:')
      }
    }
    const begin = () => {
      sheets.set(window, cancel)
      window.once('sheet-end', dispose)
      refreshMenu()
    }
    function dispose() {
      window.off('sheet-begin', begin)
      window.off('sheet-end', dispose)
      window.off('closed', dispose)
      if (sheets.delete(window)) refreshMenu()
    }
    window.once('sheet-begin', begin)
    window.once('closed', dispose)
    return dispose
  }

  const pending = new WeakMap<BrowserWindow, Promise<string | null>>()
  ipcMain.handle(DESKTOP_IPC.directoryPick, async (event) => {
    const window = getWindow()
    if (window === undefined || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) {
      throw new Error('dsh desktop: rejected directory picker from an unowned renderer')
    }
    assertDesktopSender(event, ['app'])
    const existing = pending.get(window)
    if (existing !== undefined) return existing
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    const stopWatching = process.platform === 'darwin' ? watchSheet(window) : undefined
    const result = openDirectory(window).finally(() => {
      pending.delete(window)
      stopWatching?.()
    })
    pending.set(window, result)
    return result
  })
  return (label) => {
    const window = getWindow()
    const click = window && sheets.get(window)
    return click ? [{ label, visible: false, accelerator: 'Escape', acceleratorWorksWhenHidden: true, click }] : []
  }
}

async function openDirectory(window: BrowserWindow): Promise<string | null> {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] })
  return window.isDestroyed() || canceled ? null : filePaths[0] ?? null
}
