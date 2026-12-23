"use client";

import React from "react";
import { Button } from "~/components/ui/button";
import { Box, RefreshCw } from "lucide-react";
import Link from "next/link";

type Props = {
  onRefresh: () => void;
};

export function BlueprintsHeader({ onRefresh }: Props) {
  return (
    <div className="flex items-center justify-between">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Blueprints</h1>
        <p className="text-muted-foreground">
          Manage and deploy your automation blueprints with precision and
          control
        </p>
      </div>

      <div className="flex gap-2">
        <Button asChild variant="outline" size="sm">
          <Link href="/app/blueprints/3d">
            <Box className="mr-2 h-4 w-4" />
            3D model
          </Link>
        </Button>
        <Button onClick={onRefresh} variant="outline" size="sm">
          <RefreshCw className="mr-2 h-4 w-4" />
          Refresh
        </Button>
      </div>
    </div>
  );
}

export default BlueprintsHeader;
