import type { RecipeOptionGroup } from '../shared/operations/recipeOptions';
import { recipeAdditionalPrice } from '../shared/operations/recipeOptions';

export function PosRecipeOptions({ groups, selected, onChange, price, quantity, money }: {
  groups: RecipeOptionGroup[];
  selected: string[];
  onChange: (codes: string[]) => void;
  price: number;
  quantity: number;
  money: (value: number) => string;
}) {
  if (!groups.length) return null;
  const surcharge = recipeAdditionalPrice(groups, selected);

  return <div className="space-y-3 rounded-xl border border-white/10 bg-black/15 p-3">
    {groups.map((group) => {
      const groupCodes = group.options.map(({ code }) => code);
      const count = selected.filter((code) => groupCodes.includes(code)).length;
      const instructions = group.min_selections === group.max_selections
        ? `Elige ${group.min_selections}`
        : group.min_selections === 0 ? `Opcional · hasta ${group.max_selections}`
          : `Elige entre ${group.min_selections} y ${group.max_selections}`;
      return <fieldset key={group.code}>
        <legend className="font-semibold text-ivory">{group.name} <span className="text-xs font-normal text-mist">{instructions}</span></legend>
        {group.options.length > 0 ? <div className="mt-1 flex flex-wrap gap-2">
          {group.options.map((option) => {
            const checked = selected.includes(option.code);
            return <label key={option.code} className="flex min-h-10 items-center gap-2 rounded-lg border border-white/10 px-3 py-2 text-sm text-ivory has-[:checked]:border-cyanGlow/60 has-[:disabled]:opacity-50">
              <input type="checkbox" checked={checked} disabled={group.max_selections > 1 && !checked && count >= group.max_selections}
                onChange={() => onChange(checked ? selected.filter((code) => code !== option.code) : [
                  ...selected.filter((code) => group.max_selections !== 1 || !groupCodes.includes(code)), option.code,
                ])} />
              {option.name}{option.additional_price > 0 ? ` · +${money(option.additional_price)}` : ''}
            </label>;
          })}
        </div> : <p className="text-xs text-mist">Sin opciones disponibles.</p>}
      </fieldset>;
    })}
    <dl className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t border-white/10 pt-2 text-sm text-ivory">
      <div><dt className="text-xs text-mist">Base por unidad</dt><dd>{money(price)}</dd></div>
      <div><dt className="text-xs text-mist">Adicionales por unidad</dt><dd>{money(surcharge)}</dd></div>
      <div><dt className="text-xs text-mist">Total{quantity > 1 ? ` · ${quantity} unidades` : ''}</dt><dd className="font-semibold">{money((price + surcharge) * quantity)}</dd></div>
    </dl>
  </div>;
}

