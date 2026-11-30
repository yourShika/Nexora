// Hilfe für die Tests gemeinsamer Texte: dieselben Grundbausteine wie im Editor, aber ohne Oberfläche (nicht in der App)
import { getSchema, resolveExtensions } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { TableKit } from '@tiptap/extension-table'
import { MarkdownManager } from '@tiptap/markdown'
import { DrawingNode, DrawingStroke } from './drawingnode.js'
import { Grundlage } from './grundlage.js'
import { createTexts } from './teamtext.js'

const extensions = [Grundlage, Image, TaskList, TaskItem.configure({ nested: true }), TableKit, DrawingNode, DrawingStroke]
const manager = new MarkdownManager({ extensions: resolveExtensions(extensions) })
export const codec = { schema: getSchema(extensions), parse: (md) => manager.parse(md), serialize: (json) => manager.serialize(json) }
export const texts = createTexts(codec)
