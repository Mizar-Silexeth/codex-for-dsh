import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../../contracts/dist/', import.meta.url))
const destination = fileURLToPath(new URL('../src/vendor/contracts/', import.meta.url))
await mkdir(destination, { recursive: true })
const files = (await readdir(source)).filter(file => file.endsWith('.js')).sort()
for (const file of files) await copyFile(join(source, file), join(destination, file))
console.log(`synced ${files.length} browser contract modules from packages/contracts/dist`)
