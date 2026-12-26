// Export the manager's runtime validators for non-TypeScript producers.
const {writeFileSync} = require("node:fs")
const {z} = require("zod")
const store = require("../../dist/manager/store")
for (const [name,schema] of Object.entries({
  info:store.infoSchema, metrics:store.metricsSchema,
  command:store.commandSchema, observation:store.eventSchema, health:store.healthSchema, acknowledgment:store.acknowledgmentSchema
})) {
  writeFileSync(__dirname+'/mqtt/'+name+(name === 'observation' ? '.v2' : '.v1')+'.schema.json', JSON.stringify(z.toJSONSchema(schema,{io:"input"}),null,2)+'\n')
}
