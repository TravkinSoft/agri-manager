import Link from "next/link";
import { Button } from "@/components/ui/button";

export function PrepareSeasonLink() {
  const year = new Date().getFullYear() + 1;
  return (
    <div className="mb-3">
      <Button asChild variant="outline">
        <Link prefetch={false} href={`/crop-structure?prepare=${year}`}>Подготовить сезон {year}</Link>
      </Button>
    </div>
  );
}
