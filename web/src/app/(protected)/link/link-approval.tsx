"use client";

import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Loader2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { DeviceApproval } from "~/components/devices/device-approval";
import { devicesApi } from "~/lib/api/blueprint-versions";
import { useWorkstationBlueprints } from "~/lib/workstation-blueprints";
import { useActiveWorkstation, useListWorkstations, useSetActiveWorkstation } from "~/lib/workstation-hooks";

/**
 * The approval screen on its own, sized for the phone that just scanned the QR.
 *
 * Deliberately thin: the permission form itself is `DeviceApproval`, shared with the dialog
 * and the pending list, so the three entry points cannot drift into three different sets of
 * defaults.
 */
export function LinkApproval({ code }: { code: string }) {
  const { data: active } = useActiveWorkstation();
  const { data: workstations, isLoading: listing } = useListWorkstations();
  const setActive = useSetActiveWorkstation();
  // No active workstation (a fresh sign-in, say) used to leave this page spinning for good:
  // `useActiveWorkstation` never resolves without one. One workstation is the obvious answer;
  // several get a choice below; none gets told to make one.
  const workstation = active ?? (workstations?.length === 1 ? workstations[0] : undefined);
  const blueprints = useWorkstationBlueprints(workstation?.id);
  const [approved, setApproved] = useState<string | null>(null);

  const { data, isLoading, isError } = useQuery({
    queryKey: ["devices", "lookup", code],
    queryFn: () => devicesApi.lookup(code),
    retry: false,
  });

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-md flex-col justify-center p-4">
      <Card>
        <CardHeader>
          <CardTitle>{approved ? "Device approved" : "Approve this device?"}</CardTitle>
          <CardDescription>
            {approved
              ? "It picks up its credentials within a few seconds."
              : `Pairing code ${code.toUpperCase()}`}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {approved ? (
            <div className="flex flex-col items-center gap-3 py-4 text-center">
              <CheckCircle2 className="text-primary size-10" />
              <p className="font-medium">{approved} can now sync with {workstation?.name}.</p>
              <Button asChild variant="outline">
                <Link href="/app/settings">Manage devices</Link>
              </Button>
            </div>
          ) : !workstation && !listing && workstations ? (
            workstations.length === 0 ? (
              <div className="space-y-3 py-4 text-center">
                <p className="text-sm">A device is approved into a workstation, and you have none yet.</p>
                <Button asChild variant="outline">
                  <Link href="/app">Create a workstation</Link>
                </Button>
              </div>
            ) : (
              <div className="space-y-2 py-2">
                <p className="text-muted-foreground text-sm">Which workstation should this device join?</p>
                {workstations.map((entry) => (
                  <Button
                    key={entry.id}
                    variant="outline"
                    className="w-full justify-start"
                    disabled={setActive.isPending}
                    onClick={() => setActive.mutate(entry.id)}
                  >
                    {entry.name}
                  </Button>
                ))}
              </div>
            )
          ) : isLoading || !workstation ? (
            <div className="text-muted-foreground flex items-center justify-center gap-2 py-8 text-sm">
              <Loader2 className="size-4 animate-spin" />
              Checking that code…
            </div>
          ) : isError || !data ? (
            <div className="space-y-3 py-4 text-center">
              <p className="text-sm">That code is unknown, expired, or meant for another account.</p>
              <p className="text-muted-foreground text-xs">
                Codes last ten minutes. Run <code className="font-mono">/pair</code> again to get a new one.
              </p>
              <Button asChild variant="outline">
                <Link href="/app/settings">Go to devices</Link>
              </Button>
            </div>
          ) : (
            <DeviceApproval
              userCode={code}
              workstationId={workstation.id}
              blueprints={blueprints}
              request={data}
              onApproved={(device) => setApproved(device.name)}
            />
          )}
        </CardContent>
      </Card>
    </main>
  );
}
