// Hilfe für die Tests gemeinsamer Texte: dieselben Grundbausteine wie im Editor, aber ohne Oberfläche (nicht in der App)
import { getSchema, resolveExtensions } from '@tiptap/core'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { MarkdownManager } from '@tiptap/markdown'
import StarterKit from '@tiptap/starter-kit'
import { createTexts } from './teamtext.js'

const extensions = [StarterKit, TaskList, TaskItem.configure({ nested: true }), TableKit]
const manager = new MarkdownManager({ extensions: resolveExtensions(extensions) })
export const texts = createTexts({ schema: getSchema(extensions), parse: (md) => manager.parse(md), serialize: (json) => manager.serialize(json) })
