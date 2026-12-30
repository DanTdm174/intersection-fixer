import { checkRedesigns, real } from './redesigns'

checkRedesigns('Chicago, six legs', () => real('chicago6', 41.91032, -87.67762), ['timing', 'ai', 'lanes'])
