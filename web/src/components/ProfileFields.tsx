import { ALLERGENS, CITIES, DIETS } from '../api';

export interface ProfileForm { name: string; city: string; address_line: string; diet: string; allergens: string[]; budget: string }
export const emptyProfile: ProfileForm = { name: '', city: 'Bengaluru', address_line: '', diet: 'veg', allergens: [], budget: '500' };
/** What the API expects: blank address means "use the city default". */
export const toPayload = (f: ProfileForm) => ({ ...f, address_line: f.address_line.trim() || undefined, budget: Number(f.budget) });

/** Shared by sign-up and the profile dialog. */
export function ProfileFields({ value, onChange }: { value: ProfileForm; onChange: (v: ProfileForm) => void }) {
  const set = (patch: Partial<ProfileForm>) => onChange({ ...value, ...patch });
  const toggle = (a: string) => set({ allergens: value.allergens.includes(a) ? value.allergens.filter((x) => x !== a) : [...value.allergens, a] });
  return (
    <>
      <label>Name<input required maxLength={80} autoComplete="name" value={value.name} onChange={(e) => set({ name: e.target.value })} /></label>
      <div className="row">
        <label>City<select value={value.city} onChange={(e) => set({ city: e.target.value })}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
        <label>Usual budget (₹)<input type="number" required min={50} max={100000} value={value.budget} onChange={(e) => set({ budget: e.target.value })} /></label>
      </div>
      <label>Delivery address<input minLength={3} maxLength={200} placeholder="Flat, street, area" autoComplete="street-address" value={value.address_line} onChange={(e) => set({ address_line: e.target.value })} /></label>
      <label>Diet<select value={value.diet} onChange={(e) => set({ diet: e.target.value })}>{DIETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
      <fieldset>
        <legend>Allergies</legend>
        <div className="chips">
          {ALLERGENS.map(([v, l]) => (
            <label key={v} className="chip"><input type="checkbox" checked={value.allergens.includes(v)} onChange={() => toggle(v)} />{l}</label>
          ))}
        </div>
      </fieldset>
    </>
  );
}
