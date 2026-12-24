import { checkRedesigns, madeUp } from './redesigns'

checkRedesigns('three legs', () => madeUp('three-leg'), ['lanes', 'round1'])
checkRedesigns('four legs', () => madeUp('four-leg'), ['timing', 'round1', 'round2'])
checkRedesigns('five skewed legs', () => madeUp('five-leg'), ['timing', 'lanes', 'round2'])
checkRedesigns('overpass with ramps', () => madeUp('diamond'), ['timing'])
