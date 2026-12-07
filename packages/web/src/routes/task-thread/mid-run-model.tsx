import { useMutation, useQueryClient } from '@tanstack/react-query'

import { patchRun } from '@/api/client'
import { queryKeys, useConfig, useModelRefreshAction, useRunnerModels, writePatchedRunToCaches } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { PickerPill, modelPillClass } from '@/components/picker-pill'
import { modelCatalogStatus, modelsForRunner, resolveModel } from '@/routes/new-task-form'

/**
 * The composer's model pick WHILE a run is queued or its session is open (#21). Before this hook
 * the chip was read-only there and the pick had nowhere to go — the running turn silently kept
 * its model while the badge showed nothing new. A pick now applies immediately:
 * `PATCH /runs/:id` persists it, the badge follows the record, and the thread gains a lifecycle
 * note saying what the running turn keeps and when the new model takes over (a `pi` session that
 * can re-model live says "switched"; the others say it applies at the next restart).
 *
 * Returns the chip, or `null` when the run is settled (its model is picked on Continue, where the
 * follow-up pills already carry an override) or the model policy is locked.
 */
export function useMidRunModelPick(run: ApiRun) {
  const queryClient = useQueryClient()
  const inFlight = run.status === 'running' || run.status === 'waiting' || run.status === 'queued'
  const config = useConfig()
  const modelsLocked = config.data?.modelsLocked === true
  const runner = run.runner ?? 'claude'
  const active = inFlight && !modelsLocked
  const catalog = useRunnerModels(runner, active)
  const refreshModels = useModelRefreshAction(runner)
  const defaults = config.data?.defaultModels
  const model = resolveModel(run.model ?? null, runner, defaults, catalog.data)
  const models = modelsForRunner(runner, catalog.data, [run.model, defaults?.[runner]])
  const modelLabel = models.find((m) => m.id === model)?.label ?? 'auto'
  const mutation = useMutation({
    mutationFn: (next: string) => patchRun(run.id, { model: next }),
    onSuccess: (updated) => {
      writePatchedRunToCaches(queryClient, updated)
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
    },
  })
  if (!active) return null
  return (
    <PickerPill
      slot="mid-run-model-pill"
      ariaLabel="Model"
      // No runner pill: a live session cannot switch agents, so the chip names the run's agent.
      label={`${runner} · ${modelLabel}`}
      value={model}
      className={modelPillClass}
      // The pill truncates a long id; `hint` carries what the ellipsis hides.
      hint={modelLabel}
      onPick={(next) => {
        if (!mutation.isPending) mutation.mutate(next)
      }}
      options={models.map((m) => ({ value: m.id, label: m.label, desc: m.desc }))}
      status={modelCatalogStatus(runner, catalog.data, catalog.isError)}
      action={refreshModels}
    />
  )
}