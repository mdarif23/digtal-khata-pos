import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { ReceiveItemsFormValues } from "../../schemas/receiveItem.schema";
import { Pencil, Trash } from "lucide-react";
import { Button } from "@/components/ui/button";

export function BatchListTable({
  batchList,
  handleRemoveBatch,
  handleEditBatch,
}: {
  batchList: ReceiveItemsFormValues["items"][number]["batches"];
  handleRemoveBatch: (batchIndex: number) => void;
  handleEditBatch: (batchIndex: number) => void;
}) {
  const totalQuantity = batchList.reduce(
    (sum, batch) => sum + batch.quantity,
    0,
  );
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-[100px]">Batch Number</TableHead>
          <TableHead>Quantity</TableHead>
          <TableHead>Manufacture date</TableHead>
          <TableHead>Expiry date</TableHead>
          <TableHead>Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {batchList.map((batch, batchIndex) => (
          <TableRow key={batch.batchNumber}>
            <TableCell className="font-medium">{batch.batchNumber}</TableCell>
            <TableCell>{batch.quantity}</TableCell>
            <TableCell>{batch.manufacturedDate?.toISOString().slice(0, 10) ?? "—"}</TableCell>
            <TableCell>{batch.expiryDate?.toISOString().slice(0, 10) ?? "—"}</TableCell>
            <TableCell className="whitespace-nowrap">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label={`Edit batch ${batch.batchNumber}`}
                onClick={() => handleEditBatch(batchIndex)}
              >
                <Pencil className="size-4" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 text-red-500 hover:text-red-600"
                aria-label={`Remove batch ${batch.batchNumber}`}
                onClick={() => handleRemoveBatch(batchIndex)}
              >
                <Trash className="size-4" />
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
      <TableFooter>
        <TableRow>
          <TableCell colSpan={4}>Total Quantity</TableCell>
          <TableCell className="text-right">{totalQuantity}</TableCell>
        </TableRow>
      </TableFooter>
    </Table>
  );
}
