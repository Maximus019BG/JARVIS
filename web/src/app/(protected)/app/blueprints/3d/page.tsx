import { Model3dBuilder } from "~/components/blueprints/model3d-builder";

export default function Blueprint3dPage() {
  return (
    <div className="space-y-4 p-4 md:p-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">3D model</h1>
        <p className="text-muted-foreground">
          Turn one or more blueprints of the same object into a 3D model. Guessed parts are outlined in amber.
        </p>
      </div>
      <Model3dBuilder />
    </div>
  );
}
