import { exportVariable, getInput, getState, info, saveState, setFailed, setSecret, warning } from '@actions/core'
import type { Core } from '../protocol'

/** The parts of `@actions/core` the action uses; `getIDToken` is not one of them. */
export const core: Core = { getInput, setSecret, exportVariable, saveState, getState, setFailed, warning, info }
