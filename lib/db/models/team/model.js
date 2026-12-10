import db from '../../index.js'
import {randomUUID} from 'node:crypto'
import {addGroupUser, removeGroupUser} from '../group/model.js'
import {appendCatalogEvent, catalogTransaction} from '../../catalog-events.js'

export const getTeams = () => db.teams.find({}).toArray()
export const getTeamById = id => db.teams.findOne({id})
export const getTeamsByUser = email => db.teams.find({users: email}).toArray()
export const getTeamsByGroup = group => db.teams.find({groups: group}).toArray()

async function reconcile(previous, next, session) {
    const id = (previous ?? next).id
    for (const group of previous?.groups ?? []) {
        for (const email of previous.users) {
            if (!next?.groups.includes(group) || !next.users.includes(email)) {
                await removeGroupUser(group, email, id, session)
            }
        }
    }
    for (const group of next?.groups ?? []) {
        for (const email of next.users) {
            if (!previous?.groups.includes(group) || !previous.users.includes(email)) {
                await addGroupUser(group, email, id, session)
            }
        }
    }
    await appendCatalogEvent({type: 'team', emails: [...new Set([...(previous?.users ?? []), ...(next?.users ?? [])])]}, session)
}

export const createTeam = (name, groups, users) => catalogTransaction(async session => {
    const team = {id: randomUUID().replace(/-/g, ''), name, groups, users}
    await db.teams.insertOne(team, {session})
    await reconcile(null, team, session)
    return team
})

function updateTeam(id, update, returnStats = false) {
    return catalogTransaction(async session => {
        const previous = await db.teams.findOne({id}, {session})
        const result = await db.teams.updateOne({id}, update, {session})
        if (result.modifiedCount) {
            await reconcile(previous, await db.teams.findOne({id}, {session}), session)
        }
        return returnStats ? result : previous
    })
}

export const updateTeamName = (id, name) => updateTeam(id, {$set: {name}})
export const addGroupToTeam = (id, group) => updateTeam(id, {$addToSet: {groups: group}})
export const removeGroupFromTeam = (id, group) => updateTeam(id, {$pull: {groups: group}})
export const removeGroupsFromTeam = (id, groups) => updateTeam(id, {$pullAll: {groups}}, true)
export const addUserToTeam = (id, user) => updateTeam(id, {$addToSet: {users: user}})
export const removeUserFromTeam = (id, user) => updateTeam(id, {$pull: {users: user}})
export const removeUsersFromTeam = (id, users) => updateTeam(id, {$pullAll: {users}}, true)

export const deleteTeam = id => catalogTransaction(async session => {
    const team = await db.teams.findOneAndDelete({id}, {session})
    if (team) {
        await reconcile(team, null, session)
    }
    return {deletedCount: team ? 1 : 0, acknowledged: true}
})
