// Some editors, mostly on Windows, save files as "UTF-8 with BOM" and JSON.parse rejects the BOM
export function parseJSON<T>(text: string): T {
  return JSON.parse(text.replace(/^﻿/, '')) as T
}
