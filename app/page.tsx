import { redirect } from "next/navigation";

// The Machines landing was removed — open straight into the gacha (rip) experience.
export default function Home() {
  redirect("/gacha");
}
