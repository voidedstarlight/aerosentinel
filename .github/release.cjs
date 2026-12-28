const {appendFileSync} = require('node:fs')
const apps = ['manager','sensor','ground','companion']

function plan(tag,prerelease) {
  const match = /^(?:([a-z]+)-)?v(\d+\.\d+)\.(\d+)(-[a-zA-Z0-9][a-zA-Z0-9.-]*)?$/.exec(tag)
  if(!match || (match[1] && !apps.includes(match[1]))) throw Error('Expected vX.Y.Z, manager-vX.Y.Z, sensor-vX.Y.Z, ground-vX.Y.Z or companion-vX.Y.Z')
  const [,scope,minor,patch,suffix='']=match
  const version=minor+'.'+patch+suffix
  return {apps:scope?[scope]:apps,version,minor,stable:!suffix && !prerelease}
}
module.exports=plan
if(require.main===module){
 const result=plan(process.env.RELEASE_TAG,process.env.PRERELEASE==='true')
 appendFileSync(process.env.GITHUB_OUTPUT,'plan='+JSON.stringify(result)+'\n')
}
