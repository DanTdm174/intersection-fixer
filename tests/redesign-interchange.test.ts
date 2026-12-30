import { checkRedesigns, real } from './redesigns'

checkRedesigns('Springfield', () => real('springfield', 37.25, -93.3103), ['timing', 'ai', 'lanes', 'ban', 'merge'])
