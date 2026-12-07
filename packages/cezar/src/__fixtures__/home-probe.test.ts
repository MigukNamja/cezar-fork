import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { it } from 'vitest'
it('probe', () => { writeFileSync(join(process.env.CEZ_HOME!, 'probe.json'), '{}') })
