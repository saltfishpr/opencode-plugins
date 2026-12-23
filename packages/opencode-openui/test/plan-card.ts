export function planCard(...extraFields: string[]) {
  const fields = [
    'FormControl("Plan", Select("plan", [SelectItem("basic", "Basic"), SelectItem("plus", "Plus"), SelectItem("pro", "Pro")], null, null, $plan))',
    ...extraFields,
  ];
  return `root = Card([Form("prefs", Buttons([]), [${fields.join(", ")}])])\n$plan = "basic"`;
}
