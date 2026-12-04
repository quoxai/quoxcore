// gray-matter with only data engines. Its default `javascript` engine runs eval() on a front matter block that opens
// with `---js` or `---javascript`, so any note text an agent, an import or a vault can write would run as code in
// quoxbrain (red team RT-03, 2026-11-09). Every caller in lib/ must import this module instead of gray-matter.
import grayMatter from 'gray-matter'

const refuse = (lang) => () => { throw new Error(`front matter language "${lang}" is not allowed`) }
const ENGINES = { javascript: refuse('javascript'), js: refuse('js'), coffee: refuse('coffee'), coffeescript: refuse('coffeescript'), cson: refuse('cson') }

export default function matter(input, options = {}) {
  return grayMatter(input, { ...options, engines: { ...(options.engines || {}), ...ENGINES } })
}
matter.stringify = (file, data, options = {}) => grayMatter.stringify(file, data, { ...options, engines: { ...(options.engines || {}), ...ENGINES } })
matter.test = grayMatter.test
