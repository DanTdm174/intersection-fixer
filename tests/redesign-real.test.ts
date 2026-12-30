import { checkRedesigns, real } from './redesigns'

checkRedesigns('Van Nuys', () => real('vannuys', 34.18665, -118.44875), ['timing', 'ai', 'mut'])
checkRedesigns('Manhattan', () => real('manhattan', 40.74846, -73.98465), ['timing', 'ai', 'lanes'])
checkRedesigns('Carmel', () => real('carmel', 39.978391, -86.127055), ['timing', 'ai', 'lanes'])
checkRedesigns('Ames', () => real('ames', 42.0320358, -93.610605), ['timing', 'ai', 'lanes'])
