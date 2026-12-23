export interface RecipeOption {
  code: string;
  name: string;
  additional_price: number;
}

export interface RecipeOptionGroup<Option extends RecipeOption = RecipeOption> {
  code: string;
  name: string;
  min_selections: number;
  max_selections: number;
  options: Option[];
}

export interface RecipeSelection {
  group_code: string;
  group_name: string;
  option_code: string;
  option_name: string;
  additional_price: number;
}

export const formatRecipeSelections = (selections?: RecipeSelection[]) =>
  (selections ?? []).map((selection) => selection.option_name).join(' · ');

export function orderRecipeProductLabel(item: { productName: string; recipeSelections?: RecipeSelection[] }) {
  const options = formatRecipeSelections(item.recipeSelections);
  return options ? item.productName + ' · ' + options : item.productName;
}

export const recipeSelectionKey = (selections?: RecipeSelection[]) =>
  JSON.stringify((selections ?? []).map((selection) => selection.option_code).sort());

export function recipeSelectionIsValid(groups: RecipeOptionGroup[], codes: string[]) {
  const selected = new Set(codes);
  return selected.size === codes.length
    && codes.every((code) => groups.some((group) => group.options.some((option) => option.code === code)))
    && groups.every((group) => {
      const count = group.options.filter((option) => selected.has(option.code)).length;
      return count >= group.min_selections && count <= group.max_selections;
    });
}

export function recipeAdditionalPrice(groups: RecipeOptionGroup[], codes: string[]) {
  const selected = new Set(codes);
  return groups.reduce((total, group) => total + group.options.reduce(
    (subtotal, option) => subtotal + (selected.has(option.code) ? Number(option.additional_price) : 0), 0,
  ), 0);
}

export function recipeOptionCombinations<Option extends RecipeOption>(groups: RecipeOptionGroup<Option>[]) {
  type Selection = { group: RecipeOptionGroup<Option>; option: Option };
  let combinations: Selection[][] = [[]];
  for (const group of groups) {
    const choices: Selection[][] = [];
    const selected: Selection[] = [];

    function choose(start: number) {
      if (selected.length >= group.min_selections) choices.push([...selected]);
      if (selected.length === group.max_selections) return;
      for (let index = start; index < group.options.length; index++) {
        if (selected.length + group.options.length - index < group.min_selections) break;
        selected.push({ group, option: group.options[index] });
        choose(index + 1);
        selected.pop();
      }
    }

    choose(0);
    combinations = combinations.flatMap((combination) => choices.map((choice) => [...combination, ...choice]));
  }
  return combinations;
}
