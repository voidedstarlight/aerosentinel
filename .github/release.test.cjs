const test = require('node:test')
const assert = require('node:assert/strict')
const plan = require('./release.cjs')
test('full release includes both images',()=>{
 assert.deepEqual(plan('v0.1.0',false),{apps:['manager','sensor'],version:'0.1.0',minor:'0.1',stable:true})
})
test('scoped releases and prereleases',()=>{
 assert.deepEqual(plan('sensor-v1.0.2').apps,['sensor'])
 assert.deepEqual(plan('manager-v2.3.4').apps,['manager'])
 assert.equal(plan('v1.2.3-rc.1').stable,false)
 assert.equal(plan('v1.2.3',true).stable,false)
 assert.throws(()=>plan('other-v1.2.3'))
 assert.throws(()=>plan('v1.0'))
})
