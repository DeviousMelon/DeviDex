import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import { trackableFormsWithSpecies } from '../lib/staticData';
import { useOrderedSaves } from '../lib/orderedSaves';
import { apiCall } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { useGuestProgress } from '../context/GuestProgressContext';
import { useFormPreferences } from '../context/FormPreferencesContext';
import type {
  CollectionProgress,
  DexCatalogEntry,
  FormCategory,
} from '../types';

type RawCatalogRow = {
  id: number;
  name: string;
  slug: string;
  is_default: boolean;
  form_category: FormCategory;
  is_battle_only: boolean;
  supports_placeholder: boolean;
  sprite_url: string | null;
  shiny_sprite_url: string | null;
  pokemon_species:
    | {
        id: number;
        national_dex_number: number;
        name: string;
        slug: string;
        generation: number;
      }
    | Array<{
        id: number;
        national_dex_number: number;
        name: string;
        slug: string;
        generation: number;
      }>;
};

type RawProgressRow = {
  form_id: number;
  normal_owned: boolean;
  shiny_owned: boolean;
};

export function useDexCatalog() {
  const { user } = useAuth();
  const { nationalProgress, setNationalState } = useGuestProgress();
  const { categoryEnabled } = useFormPreferences();
  const [allCatalog, setAllCatalog] = useState<DexCatalogEntry[]>([]);
  const [progress, setProgress] = useState<Record<number, CollectionProgress>>({});
  const runOrderedSave = useOrderedSaves<CollectionProgress>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!supabase) {
      setError('Supabase is not configured.');
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);

    // The catalogue is a static file now (see lib/staticData.ts).
    let allCatalogRows: RawCatalogRow[];
    try {
      allCatalogRows = (await trackableFormsWithSpecies()) as unknown as RawCatalogRow[];
    } catch (catalogError) {
      setError(catalogError instanceof Error ? catalogError.message : 'Couldn’t load the Pokémon catalogue.');
      setLoading(false);
      return;
    }

    const normalized = allCatalogRows.map((row) => {
      const species = Array.isArray(row.pokemon_species)
        ? row.pokemon_species[0]
        : row.pokemon_species;

      return {
        formId: row.id,
        formName: row.name,
        formSlug: row.slug,
        isDefault: row.is_default,
        formCategory: row.form_category ?? (row.is_default ? 'default' : 'alternate'),
        isBattleOnly: row.is_battle_only ?? false,
        supportsPlaceholder: row.supports_placeholder ?? false,
        spriteUrl: row.sprite_url ?? null,
        shinySpriteUrl: row.shiny_sprite_url ?? null,
        speciesId: species.id,
        dexNumber: species.national_dex_number,
        speciesName: species.name,
        speciesSlug: species.slug,
        generation: species.generation,
      } satisfies DexCatalogEntry;
    });

    setAllCatalog(normalized);

    if (user) {
      // The Worker returns every row at once (no 1,000-row cap to page around).
      const { data: allProgressRows, error: progressError } = await apiCall<RawProgressRow[]>(
        'get_my_progress',
        { kind: 'national' },
        [],
      );
      if (progressError) {
        setError(progressError);
        setLoading(false);
        return;
      }

      setProgress(Object.fromEntries(
        allProgressRows.map((row) => [
          row.form_id,
          {
            formId: row.form_id,
            normalOwned: row.normal_owned,
            shinyOwned: row.shiny_owned,
          } satisfies CollectionProgress,
        ]),
      ));
    } else {
      setProgress(nationalProgress);
    }

    setLoading(false);
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  async function setCollectionState(formId: number, normalOwned: boolean, shinyOwned: boolean) {
    if (!supabase) return { error: 'Supabase is not configured.' };

    if (!user) {
      const next = { formId, normalOwned, shinyOwned };
      setProgress((current) => ({ ...current, [formId]: next }));
      setNationalState(formId, normalOwned, shinyOwned);
      return { error: null };
    }

    const before = progress[formId] ?? {
      formId,
      normalOwned: false,
      shinyOwned: false,
    };
    const next = { formId, normalOwned, shinyOwned };

    setProgress((current) => ({ ...current, [formId]: next }));

    return runOrderedSave(
      String(formId),
      before,
      next,
      async () => {
        // Not owned at all = no row, unless it has a note (never lose a
        // note); the Worker handles both cases.
        const { error: saveError } = await apiCall('set_progress', {
          kind: 'national',
          form_id: formId,
          normal_owned: normalOwned,
          shiny_owned: shinyOwned,
        }, null);
        return { error: saveError };
      },
      (confirmedState) => setProgress((current) => ({ ...current, [formId]: confirmedState })),
    );
  }

  // Base species always count. Optional categories are filtered locally so
  // switching a form rule is instant and does not make another database call.
  const catalog = useMemo(
    () => allCatalog.filter((entry) => entry.formCategory === 'default' || categoryEnabled(entry.formCategory)),
    [allCatalog, categoryEnabled],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<FormCategory, number> = {
      default: 0,
      regional: 0,
      alternate: 0,
      pattern: 0,
      gender: 0,
      battle: 0,
      special: 0,
    };

    allCatalog.forEach((entry) => { counts[entry.formCategory] += 1; });
    return counts;
  }, [allCatalog]);

  const stats = useMemo(() => {
    const total = catalog.length;
    const livingOwned = catalog.filter((entry) => progress[entry.formId]?.normalOwned).length;
    const shinyOwned = catalog.filter((entry) => progress[entry.formId]?.shinyOwned).length;
    const alternateForms = catalog.filter((entry) => !entry.isDefault).length;
    const availableAlternateForms = Math.max(allCatalog.length - categoryCounts.default, 0);

    return {
      total,
      livingOwned,
      shinyOwned,
      alternateForms,
      availableAlternateForms,
    };
  }, [catalog, progress, allCatalog.length, categoryCounts.default]);

  return {
    catalog,
    allCatalog,
    progress,
    stats,
    categoryCounts,
    loading,
    error,
    reload: load,
    setCollectionState,
  };
}
